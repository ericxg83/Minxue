import qrcode from 'qrcode-generator'

/**
 * 二维码 data URL（打印 PDF 与卷面预览共用同一生成口径）。
 * 预览右上角显示的码必须与打印卷面是同一个 qrContent，
 * 老师在预览里就能扫码验证落点，不必先打印。
 */
export function generateQRDataUrl(text, size = 260) {
  if (!text) return null
  try {
    const qr = qrcode(0, 'M')
    qr.addData(text)
    qr.make()
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    const cellSize = size / qr.getModuleCount()
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, size, size)
    ctx.fillStyle = '#000000'
    for (let row = 0; row < qr.getModuleCount(); row++) {
      for (let col = 0; col < qr.getModuleCount(); col++) {
        if (qr.isDark(row, col)) {
          ctx.fillRect(
            Math.floor(col * cellSize),
            Math.floor(row * cellSize),
            Math.ceil(cellSize),
            Math.ceil(cellSize)
          )
        }
      }
    }
    return canvas.toDataURL('image/png')
  } catch (e) {
    console.warn('QR code generation failed:', e)
    return null
  }
}
