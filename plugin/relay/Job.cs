using System.Runtime.InteropServices;

// The dedicated manager owns this non-inheritable handle for its entire lifetime.
// On Windows, closing the last handle also stops gh and its SSH children.
internal static class Job
{
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, int size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

    internal static void Protect()
    {
        if (!OperatingSystem.IsWindows()) return;
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        int size = IntPtr.Size == 8 ? 144 : 112;
        var data = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.Copy(new byte[size], 0, data, size);
            Marshal.WriteInt32(data, 16, 0x2000);
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, data, size)
                || !AssignProcessToJobObject(job, GetCurrentProcess())) throw new IOException();
        }
        finally { Marshal.FreeHGlobal(data); }
    }
}
