using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

internal static class Program
{
    const PipeOptions Options = PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly;
    static readonly string Scope = "orca-cs-" + Convert.ToHexString(SHA256.HashData(
        Encoding.UTF8.GetBytes(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile))))[..16];
    static readonly string Generation = Guid.NewGuid().ToString("N");
    static readonly object Gate = new();
    static int active;
    static long idleSince = Environment.TickCount64;
    static volatile bool closing;
    static string phase = "init";

    static async Task<int> Main(string[] args)
    {
        try
        {
            if (args is ["status"] || args is ["stop" or "stop-idle", var id] && Guid.TryParseExact(id, "N", out _))
                return await Control(args);
            if (args.Length < 2 || !Regex.IsMatch(args[1], @"\Aorca-cs-[1-9][0-9]{0,15}-[1-9][0-9]{0,15}\z")) return 2;
            if (args is ["replace", _, var digest]) return ConfigFile.Replace(args[1], digest);
            if (args is ["proxy", var alias]) return await Proxy(alias);
            if (args is ["serve", _, var name, var login, var gh, var ssh, var parent]
                && Regex.IsMatch(name, @"\A[a-z0-9][a-z0-9-]{0,99}\z")
                && Regex.IsMatch(login, @"\A[A-Za-z_][A-Za-z0-9_.-]*\z")
                && Path.IsPathFullyQualified(gh) && Path.IsPathFullyQualified(ssh))
            {
                // Keep the owning thread alive across awaits.
                using var mutex = new Mutex(true, Scope, new NamedWaitHandleOptions { CurrentUserOnly = true }, out bool created);
                if (!created) { Console.WriteLine("busy"); return 3; }
                using var app = Process.GetProcessById(int.Parse(parent));
                Job.Protect();
                try { return Serve(args[1], name, login, gh, ssh, app).GetAwaiter().GetResult(); }
                finally { mutex.ReleaseMutex(); }
            }
        }
        catch (Exception)
        {
            if (args.FirstOrDefault() == "serve") Console.WriteLine("failed-" + phase);
            else Console.Error.WriteLine("Codespaces relay unavailable");
        }
        return 1;
    }

    static NamedPipeServerStream Listen(string key) =>
        new(RelayPipes.Name(Scope, key), PipeDirection.InOut, 64, PipeTransmissionMode.Byte, Options);

    // A duplex named pipe cannot close just its write side. Frame the upstream
    // bytes so a zero length can signal EOF while downstream remains readable.
    const int ChunkSize = 16384;
    static string DataPipe(string alias) => "-v2-" + alias;

    static void SendInput(Stream pipe)
    {
        using var input = Console.OpenStandardInput();
        var frame = new byte[sizeof(ushort) + ChunkSize];
        while (true)
        {
            int count = input.Read(frame, sizeof(ushort), ChunkSize);
            BinaryPrimitives.WriteUInt16BigEndian(frame, (ushort)count);
            pipe.Write(frame, 0, sizeof(ushort) + count);
            if (count == 0) return;
        }
    }

    static async Task ForwardInput(Stream pipe, TcpClient tcp, CancellationToken token)
    {
        var header = new byte[sizeof(ushort)];
        var buffer = new byte[ChunkSize];
        var stream = tcp.GetStream();
        while (true)
        {
            await pipe.ReadExactlyAsync(header, token);
            int count = BinaryPrimitives.ReadUInt16BigEndian(header);
            if (count == 0)
            {
                tcp.Client.Shutdown(SocketShutdown.Send);
                return;
            }
            if (count > ChunkSize) throw new IOException("Invalid relay frame.");
            await pipe.ReadExactlyAsync(buffer.AsMemory(0, count), token);
            await stream.WriteAsync(buffer.AsMemory(0, count), token);
        }
    }

    static async Task DrainOutput(Task up, Task down)
    {
        // Local EOF can precede the last response. Remote EOF must release the
        // connection even when the input task is still blocked on a read.
        if (await Task.WhenAny(up, down) == up) await up;
        await down;
    }

    static async Task<int> Proxy(string alias)
    {
        using var pipe = new NamedPipeClientStream(".", RelayPipes.Name(Scope, DataPipe(alias)), PipeDirection.InOut, Options);
        await pipe.ConnectAsync(1200);
        // Redirected console input can block synchronously.
        var up = Task.Factory.StartNew(() => SendInput(pipe),
            TaskCreationOptions.LongRunning);
        var down = Task.Run(() => pipe.CopyToAsync(Console.OpenStandardOutput(), 16384));
        await DrainOutput(up, down);
        return 0;
    }

    static async Task<int> Control(string[] args)
    {
        string name;
        try { name = RelayPipes.Name(Scope, "-ctl"); }
        catch (IOException e) when (args[0] == "status" && e is FileNotFoundException or DirectoryNotFoundException)
        {
            Console.WriteLine("idle");
            return 0;
        }
        using var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, Options);
        try { await pipe.ConnectAsync(750); }
        catch (TimeoutException) when (args[0] == "status") { Console.WriteLine("idle"); return 0; }
        using var deadline = new CancellationTokenSource(5000);
        var command = args[0] switch { "status" => "?", "stop-idle" => "-" + args[1], _ => "!" + args[1] };
        await pipe.WriteAsync(Encoding.ASCII.GetBytes(command), deadline.Token);
        using var reader = new StreamReader(pipe);
        string? reply = await reader.ReadLineAsync(deadline.Token);
        if (reply == null) return 1;
        Console.WriteLine(reply);
        return 0;
    }

    static async Task Manage(string alias, CancellationTokenSource session, Process tunnel)
    {
        while (!closing && !session.IsCancellationRequested)
        {
            using var pipe = Listen("-ctl");
            await pipe.WaitForConnectionAsync(session.Token);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
            timeout.CancelAfter(4000);
            try
            {
                byte[] buf = new byte[33];
                await pipe.ReadExactlyAsync(buf.AsMemory(0,1), timeout.Token);
                bool onlyIdle = buf[0] == '-';
                bool stop = onlyIdle || buf[0] == '!';
                if (stop) await pipe.ReadExactlyAsync(buf.AsMemory(1), timeout.Token);
                string reply;
                lock (Gate)
                {
                    // Check under the same lock that admits new connections.
                    if (stop && (!onlyIdle || active == 0) && Encoding.ASCII.GetString(buf, 1, 32) == Generation) closing = true;
                    reply = closing ? "stopping" : JsonSerializer.Serialize(new {
                        alias, generation = Generation, active
                    });
                }
                if (closing)
                {
                    Kill(tunnel);
                    reply = "stopped";
                }
                await pipe.WriteAsync(Encoding.ASCII.GetBytes(reply + "\n"), timeout.Token);
                if (closing) session.Cancel();
            }
            catch (Exception e) when (e is IOException or OperationCanceledException) { }
        }
    }

    static async Task Accept(string alias, int port, Process gh, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            var pipe = Listen(DataPipe(alias));
            try { await pipe.WaitForConnectionAsync(token); }
            catch { pipe.Dispose(); throw; }
            lock (Gate)
            {
                if (closing) { pipe.Dispose(); return; }
                active++;
            }
            _ = Forward(pipe, port, gh, token);
        }
    }

    static async Task Forward(NamedPipeServerStream pipe, int port, Process gh, CancellationToken token)
    {
        using (pipe)
        try
        {
            using var tcp = new TcpClient(AddressFamily.InterNetwork) { NoDelay = true };
            if (!Listener.Owned(gh, port)) return;
            await tcp.ConnectAsync(IPAddress.Loopback, port, token);
            if (!Listener.Owned(gh, port)) return;
            using var stream = tcp.GetStream();
            var up = ForwardInput(pipe, tcp, token);
            var down = stream.CopyToAsync(pipe, 16384, token);
            await DrainOutput(up, down);
        }
        catch (Exception e) when (e is IOException or SocketException or OperationCanceledException or ObjectDisposedException) { }
        finally
        {
            lock (Gate) { if (--active == 0) idleSince = Environment.TickCount64; }
        }
    }

    static Process Launch(string file, params string[] args)
    {
        var info = new ProcessStartInfo(file) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardError = true, RedirectStandardOutput = true };
        foreach (var value in args) info.ArgumentList.Add(value);
        var p = Process.Start(info)!;
        p.StandardInput.Close();
        _ = p.StandardError.BaseStream.CopyToAsync(Stream.Null);
        return p;
    }

    static void Kill(Process p)
    {
        if (p.HasExited) return;
        try
        {
            p.Kill(entireProcessTree: true);
        }
        catch (Exception e) when ((e is InvalidOperationException or System.ComponentModel.Win32Exception) && p.HasExited)
        {
            // The process exited between the initial check and the kill request.
            return;
        }
        if (!p.WaitForExit(3000)) throw new IOException("Relay process did not exit.");
    }

    static async Task<int> Serve(string alias, string name, string login, string gh, string ssh, Process app)
    {
        phase = "listener";
        var binary = Environment.ProcessPath!.Replace('\\','/');
        var dll = typeof(Program).Assembly.Location.Replace('\\','/');
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!Path.IsPathFullyQualified(home)) return 2;
        string root = Path.Combine(home, ".ssh");
        if (Regex.IsMatch(binary + dll + root, "[\u0000-\u001f\"<>|&%!^$`]")) return 2;
        using var pipes = new RelayPipes();
        string proxy = $"\"{binary}\" \"{dll}\" proxy {alias}";
        using var session = new CancellationTokenSource();
        using var setup = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        app.EnableRaisingEvents = true;
        app.Exited += (_, _) => { try { session.Cancel(); } catch (ObjectDisposedException) { } };
        if (app.HasExited) return 4;
        setup.CancelAfter(TimeSpan.FromSeconds(50));
        var token = setup.Token;
        using var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        int port = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
        string known = Path.Combine(root, alias + ".known_hosts").Replace('\\','/');
        string[] options = ["-4","-F","none","-i",Path.Combine(root,"codespaces.auto"),"-T",
            "-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","ConnectTimeout=15",
            "-o","StrictHostKeyChecking=yes","-o","UpdateHostKeys=no","-o","GlobalKnownHostsFile=none",
            "-o","NoHostAuthenticationForLocalhost=no","-o","HostKeyAlias="+alias,
            "-o","UserKnownHostsFile=\""+known+"\""];
        Task server = Task.CompletedTask, control = Task.CompletedTask;
        using var tunnel = Launch(gh, ["codespace","ssh","-c",name,"--server-port",port.ToString(),"--",
            ..options, "-N"]);
        try
        {
            _ = tunnel.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            var exited = tunnel.WaitForExitAsync();
            while (!Listener.Owned(tunnel, port))
            {
                if (tunnel.HasExited) throw new IOException();
                await Task.Delay(150, token);
            }
            phase = "ssh";
            server = Accept(alias, port, tunnel, session.Token);
            using var check = Launch(ssh, [..options, "-o","ProxyCommand="+proxy,login+"@"+alias,"whoami"]);
            try
            {
                var result = await check.StandardOutput.ReadToEndAsync(token);
                await check.WaitForExitAsync(token);
                if (check.ExitCode != 0 || result.Trim() != login || server.IsCompleted || tunnel.HasExited)
                    throw new IOException();
            }
            finally { Kill(check); }
            phase = "ack";
            // Make generation-scoped cleanup available before the worker can commit.
            control = Manage(alias, session, tunnel);
            if (control.IsCompleted || session.IsCancellationRequested) throw new IOException();
            Console.WriteLine($"ready {Generation}");
            if (await Console.In.ReadLineAsync(token) != "commit" || session.IsCancellationRequested) return 4;
            Console.WriteLine(Generation);
            const long idleLimit = 300_000;
            // Connections reset idleSince under Gate. Recheck only at the earliest possible expiry.
            while (!session.IsCancellationRequested)
            {
                long remaining;
                lock (Gate)
                {
                    if (closing) break;
                    remaining = active > 0 ? idleLimit : idleLimit - (Environment.TickCount64 - idleSince);
                    if (remaining <= 0)
                    {
                        closing = true;
                        return 0;
                    }
                }
                var deadline = Task.Delay(TimeSpan.FromMilliseconds(remaining), session.Token);
                if (await Task.WhenAny(deadline, exited, server, control) != deadline) break;
            }
            // A stop request must finish killing gh and acknowledge before disposing its pipe.
            if (closing) await Task.WhenAny(control, Task.Delay(4000));
            return 0;
        }
        finally
        {
            session.Cancel();
            Kill(tunnel);
            // Dispose listening sockets before removing their private directory.
            await Task.WhenAll(server, control).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }
}
