const API_BASE = 'https://minxue-api.onrender.com/api'

export async function onRequest(context) {
  const { request } = context
  const url = new URL(request.url)
  
  // Reconstruct the API path (remove /api/ prefix and append to API_BASE)
  const apiPath = url.pathname.replace(/^\/api/, '')
  const targetUrl = API_BASE + apiPath + url.search

  try {
    // Clone request headers, removing host-related headers
    const headers = new Headers(request.headers)
    headers.set('Host', new URL(API_BASE).host)

    const response = await fetch(targetUrl, {
      // proxy-image 的签名 302 须交回浏览器直连 OSS，Pages 跟随会把整图流量扛下来
      redirect: apiPath.startsWith('/proxy-image') ? 'manual' : 'follow',
      method: request.method,
      headers,
      body: request.method !== 'GET' && request.method !== 'HEAD' ? await request.arrayBuffer() : undefined
    })

    // 后端被托管方暂停时，上游回的是英文 HTML 页（Service Suspended），
    // 前端按 JSON 解析失败只会显示英文状态字、还会重试三次干等。
    // 这里翻译成一句大白话 JSON，并带 code 让前端知道不要重试、数据没丢。
    if (response.status === 503 && (response.headers.get('content-type') || '').includes('text/html')) {
      const text = await response.text()
      if (/Service Suspended/i.test(text)) {
        return new Response(JSON.stringify({
          error: '系统后端暂停中，数据没有丢。批改、上传暂时用不了，恢复后会自动可用，请稍后再试。',
          code: 'BACKEND_SUSPENDED'
        }), {
          status: 503,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*'
          }
        })
      }
      const headers503 = new Headers(response.headers)
      headers503.set('Access-Control-Allow-Origin', '*')
      return new Response(text, { status: response.status, headers: headers503 })
    }

    // Clone response and update CORS headers
    const responseHeaders = new Headers(response.headers)
    responseHeaders.set('Access-Control-Allow-Origin', '*')

    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders
    })
  } catch (error) {
    return new Response(`API proxy error: ${error.message}`, { status: 502 })
  }
}
