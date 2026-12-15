/**
 * antdToast.js —— antd-mobile Toast 的动态加载入口（2026-12-15）
 *
 * 背景：StudentSwitcher / WorksheetPicker / ImageCropper 被 App 静态导入，
 * 三者只为 Toast.show 静态 import antd-mobile，把整个 antd-mobile chunk
 * （JS+CSS gzip 约 151KB，占移动端首屏预载约 38%）拖进首屏。
 * 改为用到时才动态 import（同 wrongBookPdfExporter 的既有做法）：
 * 外观与层级与原来完全一致，只是首次弹 Toast 时多加载一次该 chunk
 * （hash 资源 immutable 缓存，之后免回源）。
 */
export function showAntdToast(options) {
  import('antd-mobile')
    .then(({ Toast }) => Toast.show(options))
    .catch((err) => {
      // chunk 加载失败（离线等）时提示会丢，只记录不打断主流程
      console.error('[antdToast] Toast 加载失败', err)
    })
}
