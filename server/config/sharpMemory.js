/**
 * sharp/libvips 原生内存收口（2026-12-25 20:00 轮实锤）。
 *
 * 生产 health 实测：进程 rss 385MB，JS heapUsed 仅 52MB、external 5MB，
 * 涨的全是原生内存；部署重启后 rss 199MB、约 2 小时涨回 385MB，
 * Render 免费实例上限 512MB，此前多次超内存自动重启（批改中途被打断）。
 * 全仓此前从未配置 sharp：libvips 默认缓存上限 memory 50MB/files 20/
 * items 100，整页大图处理完仍留缓存不还。本地同口径实测（12 张
 * 2400×3400 页图做缩放/裁剪/灰度 raw）：默认 rss 291MB，关缓存后
 * 253MB，省约 38MB 且缓存不再随处理量涨。
 *
 * 必须在 index.js 里紧跟 loadEnv 之后 import：libvips 缓存/并发是进程级
 * 全局设置，先于各清扫与 worker 模块求值才保证全进程同口径。
 * concurrency 钉 1：免费实例 CPU 本就受限（本地实测默认即 1），钉死防
 * 换实例规格后多线程各开一份原生缓冲。配置失败绝不阻断启动。
 */
import sharp from 'sharp'

try {
  sharp.cache(false)
  sharp.concurrency(1)
} catch (e) {
  console.warn('[sharpMemory] 配置失败，按默认运行:', e.message)
}

export function getSharpMemoryDiagnostics() {
  try {
    const cache = sharp.cache()
    return {
      sharpCacheMaxMb: cache?.memory?.max ?? null,
      sharpCacheCurrentMb: cache?.memory?.current ?? null,
      sharpConcurrency: sharp.concurrency(),
    }
  } catch {
    return { sharpCacheMaxMb: null, sharpCacheCurrentMb: null, sharpConcurrency: null }
  }
}

export default sharp
