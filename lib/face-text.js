const FACE_TAG = /<faceType=(\d+)\b([^>]*)>/gi
const FACE_EXT = /\bext="([^"]*)"/

function faceLabel(attrs) {
  const match = FACE_EXT.exec(String(attrs || ''))
  if (!match) return ''
  try {
    const payload = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'))
    return String(payload?.text || '').trim()
  } catch {
    return ''
  }
}

/** Turn QQ face tags into readable labels; a faceType=6 tag duplicates its image attachment. */
export function decodeFaceTags(text, { hasImage = false } = {}) {
  const source = String(text ?? '')
  if (!source.includes('<faceType=')) return source
  const decoded = source.replace(FACE_TAG, (_tag, type, attrs) => {
    const label = faceLabel(attrs)
    if (String(type) === '6' && hasImage) return ''
    return label || (String(type) === '6' ? '' : '[表情]')
  })
  return decoded.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
