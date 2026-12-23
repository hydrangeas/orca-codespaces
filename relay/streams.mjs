import { once } from 'node:events'
import { Socket } from 'node:net'
import { connect } from './ipc.mjs'
import { owned } from './listener.mjs'

const limit = 16384

// A Windows pipe cannot half-close. Frame the upstream only. A zero frame
// closes the TCP write side, leaving delayed SSH responses readable.
async function send(input, pipe, signal) {
  for await (const chunk of input) {
    for (let i = 0; i < chunk.length; i += limit) {
      const size = Math.min(limit, chunk.length - i)
      const frame = Buffer.allocUnsafe(size + 2)
      frame.writeUInt16BE(size)
      chunk.copy(frame, 2, i, i + size)
      if (!pipe.write(frame)) await once(pipe, 'drain', { signal })
    }
  }
  if (!signal.aborted) pipe.write(Buffer.alloc(2))
}

export async function proxy(alias) {
  const pipe = await connect(alias, 1200)
  const done = new AbortController()
  const output = process.stdout
  output.on('error', () => pipe.destroy(Error('output')))
  try {
    send(process.stdin, pipe, done.signal).catch(() => pipe.destroy(Error('input')))
    pipe.pipe(output, { end: false })
    await once(pipe, 'end')
    return 0
  } finally {
    done.abort()
    process.stdin.destroy()
    pipe.destroy()
  }
}

export async function receive(pipe, tcp, signal) {
  let high = -1
  let remaining = 0
  for await (const data of pipe.iterator({ destroyOnReturn: false })) {
    let i = 0
    while (i < data.length) {
      if (!remaining) {
        if (high < 0) high = data[i++]
        if (i === data.length) continue
        remaining = high * 256 + data[i++]
        high = -1
        if (remaining > limit) throw Error('frame')
        if (!remaining) {
          if (i !== data.length) throw Error('after EOF')
          tcp.end()
          return
        }
      }
      const bytes = Math.min(remaining, data.length - i)
      if (bytes && !tcp.write(data.subarray(i, i + bytes))) await once(tcp, 'drain', { signal })
      i += bytes
      remaining -= bytes
    }
  }
  throw Error('incomplete input')
}

export async function forward(pipe, child, port) {
  const tcp = new Socket()
  const done = new AbortController()
  const { signal } = done
  const close = () => { done.abort(); tcp.destroy() }
  pipe.once('close', close)
  pipe.on('error', close)
  tcp.on('error', () => pipe.destroy())
  try {
    if (!await owned(child, port, signal)) return
    tcp.setNoDelay(true)
    tcp.connect(port, '127.0.0.1')
    await once(tcp, 'connect', { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) })
    if (!await owned(child, port, signal)) return
    receive(pipe, tcp, signal).catch(() => pipe.destroy())
    tcp.pipe(pipe)
    // Hold the active slot until the last downstream write is flushed.
    await once(pipe, 'finish', { signal })
  } finally {
    close()
    pipe.destroy()
  }
}
