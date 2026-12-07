import { deflateSync } from 'node:zlib'
import { writeFile } from 'node:fs/promises'
// Original Wstun UI icon: no external graphics or font dependency.
const size = 1024
const rgba = Buffer.alloc(size * (size * 4 + 1))
const points = [[240, 330], [348, 665], [512, 440], [676, 665], [784, 330]]
function segmentDistance(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1]
  const t = Math.max(0, Math.min(1, ((x-a[0])*dx+(y-a[1])*dy)/(dx*dx+dy*dy)))
  return Math.hypot(x-a[0]-t*dx, y-a[1]-t*dy)
}
for (let y = 0; y < size; y++) {
  const start = y * (size * 4 + 1); rgba[start] = 0
  for (let x = 0; x < size; x++) {
    const qx = Math.abs(x - 511.5) - 300, qy = Math.abs(y - 511.5) - 300
    const edge = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 170
    const alpha = Math.max(0, Math.min(1, .5 - edge))
    let distance = Infinity
    for (let i = 1; i < points.length; i++) distance = Math.min(distance, segmentDistance(x, y, points[i-1], points[i]))
    const white = Math.max(0, Math.min(1, 35.5 - distance))
    const index = start + 1 + x * 4
    const base = [49, 92, 222]
    for (let c = 0; c < 3; c++) rgba[index+c] = Math.round(base[c] * (1-white) + 255*white)
    rgba[index+3] = Math.round(alpha*255)
  }
}
function crc(bytes) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let i=0;i<8;i++) value = (value>>>1)^((value&1)?0xedb88320:0) } return (value^0xffffffff)>>>0 }
function chunk(name, bytes) { const type=Buffer.from(name); const result=Buffer.alloc(bytes.length+12); result.writeUInt32BE(bytes.length); type.copy(result,4); bytes.copy(result,8); result.writeUInt32BE(crc(Buffer.concat([type,bytes])),bytes.length+8); return result }
const header=Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size,4); header[8]=8; header[9]=6
await writeFile(new URL('../resources/icon.png',import.meta.url),Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(rgba)),chunk('IEND',Buffer.alloc(0))]))
console.log('Created original application icon')
