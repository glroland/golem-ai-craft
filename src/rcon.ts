import { connect } from 'node:net'

const AUTH = 3
const COMMAND = 2

export function packet(id: number, type: number, body: string): Buffer {
  const length = Buffer.byteLength(body) + 10
  const buffer = Buffer.alloc(length + 4) // the last two bytes stay zero
  buffer.writeInt32LE(length, 0)
  buffer.writeInt32LE(id, 4)
  buffer.writeInt32LE(type, 8)
  buffer.write(body, 12)
  return buffer
}

/**
 * Log in to the server console, run the commands in order and return each reply.
 * RCON is not encrypted, and replies over 4 KB are cut off (ours are a line each).
 */
export function rcon(
  host: string, port: number, password: string, commands: string[], timeoutMs = 10_000,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port })
    const replies: string[] = []
    let received = Buffer.alloc(0)
    let sent = -1 // index of the command awaiting a reply; -1 while logging in
    const fail = (message: string) => {
      socket.destroy()
      reject(new Error(`RCON ${host}:${port}: ${message}`))
    }
    // The server reads one packet at a time, so wait for each reply before the next command.
    const next = () => {
      sent++
      if (sent < commands.length) return void socket.write(packet(sent + 1, COMMAND, commands[sent]!))
      socket.end()
      resolve(replies)
    }
    socket.setTimeout(timeoutMs, () => fail('timed out'))
    socket.on('error', (error) => fail(error.message))
    socket.on('close', () => fail('connection closed')) // no effect once resolved
    socket.on('connect', () => socket.write(packet(0, AUTH, password)))
    socket.on('data', (data: Buffer) => {
      received = Buffer.concat([received, data])
      while (received.length >= 4 && received.length >= received.readInt32LE(0) + 4) {
        const end = received.readInt32LE(0) + 4
        const id = received.readInt32LE(4)
        const body = received.toString('utf8', 12, end - 2)
        received = received.subarray(end)
        if (id === -1) return fail('wrong password')
        if (sent >= 0) replies.push(body)
        next()
      }
    })
  })
}
