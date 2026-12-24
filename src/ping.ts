import mc from 'minecraft-protocol'

const [host = 'localhost', port = '25565'] = (process.argv[2] ?? '').split(':').filter(Boolean)
const result = await mc.ping({ host, port: Number(port) })
console.log('version' in result ? result.version : result)
process.exit(0)
