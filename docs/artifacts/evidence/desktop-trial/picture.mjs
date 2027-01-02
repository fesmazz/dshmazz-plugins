import zlib from 'node:zlib'

/** The part of a PNG (8 bit, RGB or RGBA) that has the green of the test apps, from 0 to 1. */
export function greenShare(file) {
  const [width, height, type] = [file.readUInt32BE(16), file.readUInt32BE(20), file[25]]
  const size = { 2: 3, 6: 4 }[type]
  if (file.toString('latin1', 1, 4) !== 'PNG' || file[24] !== 8 || size === undefined) throw new Error('another kind of picture')
  const parts = []
  for (let at = 8; at < file.length;) { const length = file.readUInt32BE(at); if (file.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + length)); at += length + 12 }
  const data = zlib.inflateSync(Buffer.concat(parts))
  const row = width * size
  let before = Buffer.alloc(row)
  let green = 0
  for (let y = 0; y < height; y++) {
    const filter = data[y * (row + 1)]
    const line = Buffer.from(data.subarray(y * (row + 1) + 1, (y + 1) * (row + 1)))
    for (let x = 0; x < row; x++) {
      const [left, up, corner] = [x < size ? 0 : line[x - size], before[x], x < size ? 0 : before[x - size]]
      const guess = left + up - corner
      const [a, b, c] = [Math.abs(guess - left), Math.abs(guess - up), Math.abs(guess - corner)]
      line[x] += [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner][filter]
    }
    for (let x = 0; x < row; x += size) if (line[x] < 12 && Math.abs(line[x + 1] - 153) < 12 && line[x + 2] < 12) green++
    before = line
  }
  return Math.round(green / (width * height) * 100) / 100
}
