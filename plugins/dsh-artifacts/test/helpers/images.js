/** The first bytes of each image type, with something behind them. */

const more = Buffer.from('rest of the file')
const of = (head) => Buffer.concat([Buffer.from(head, 'latin1'), more])

export const IMAGES = Object.freeze({
  png: of('\x89PNG\r\n\x1a\n'),
  jpeg: of('\xff\xd8\xff\xe0'),
  webp: of('RIFF\x10\x00\x00\x00WEBP'),
  gif: of('GIF89a'),
})
