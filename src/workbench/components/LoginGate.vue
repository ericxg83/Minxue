<template>
  <slot v-if="mode === 'authed'" />
  <div v-else class="login-page">
    <div class="login-card">
      <p class="login-brand">{{ title }}</p>
      <p class="login-sub">{{ sub }}</p>
      <template v-if="mode === 'error'">
        <div v-if="error" class="login-error">{{ error }}</div>
        <button class="login-button" @click="check()">重新连接</button>
      </template>
      <form v-else-if="mode !== 'loading'" @submit.prevent="submit">
        <template v-if="mode === 'setup' || mode === 'forgot'">
          <label class="login-label" for="wb-auth-code">{{ mode === 'setup' ? '设置码' : '恢复码' }}</label>
          <input id="wb-auth-code" v-model="code" class="login-input" autocomplete="off" required />
        </template>
        <label class="login-label" for="wb-auth-password">{{ mode === 'login' ? '口令' : '新口令（至少 8 位）' }}</label>
        <input
          id="wb-auth-password" v-model="password" class="login-input" type="password"
          :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" required
        />
        <template v-if="mode === 'setup' || mode === 'forgot'">
          <label class="login-label" for="wb-auth-confirm">再输入一次口令</label>
          <input
            id="wb-auth-confirm" v-model="confirm" class="login-input" type="password"
            autocomplete="new-password" required
          />
          <p class="login-hint">请把口令和设置码记好：口令忘了，凭设置码可以重设。</p>
        </template>
        <div v-if="error" class="login-error">{{ error }}</div>
        <button class="login-button" type="submit" :disabled="busy">
          {{ busy ? '请稍等…' : mode === 'setup' ? '设置并进入' : mode === 'forgot' ? '重设并进入' : '进入系统' }}
        </button>
        <button v-if="mode === 'login'" type="button" class="login-link" @click="switchMode('forgot')">忘记口令？</button>
        <button v-if="mode === 'forgot'" type="button" class="login-link" @click="switchMode('login')">返回登录</button>
      </form>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue'
import {
  fetchAuthMe,
  setupPassword,
  loginWithPassword,
  resetPassword,
  isTransientAuthError,
  UNAUTHORIZED_EVENT,
} from '../../services/authClient'

const mode = ref('loading')
const code = ref('')
const password = ref('')
const confirm = ref('')
const error = ref('')
const busy = ref(false)

const titles = {
  loading: ['敏学教师工作台', '正在打开，请稍等…'],
  setup: ['首次设置口令', '这是第一次使用登录。输入设置码，再给自己定一个口令（至少 8 位），以后打开系统输这个口令即可。'],
  login: ['敏学教师工作台', '输入口令进入系统。这台设备会记住 30 天。'],
  forgot: ['重设口令', '输入恢复码（就是首次设置用的设置码），再定一个新口令。'],
  error: ['敏学教师工作台', '暂时连不上服务器。'],
}
const title = computed(() => titles[mode.value][0])
const sub = computed(() => (mode.value === 'loading' && error.value ? error.value : titles[mode.value][1]))

async function check(attempt = 0) {
  mode.value = 'loading'
  error.value = attempt > 0 ? `系统正在唤醒，自动重试第 ${attempt} 次…` : ''
  try {
    const me = await fetchAuthMe()
    error.value = ''
    mode.value = me.authenticated ? 'authed' : me.configured ? 'login' : 'setup'
  } catch (err) {
    // 登录自动重试：冷启动/重启/网络抖动不让老师手动点「重新连接」，
    // 每 5 秒自动重试最多 12 次（约 1 分钟+请求耗时），仍失败才给手动按钮。
    // 网关类状态码（429/502/503/504）同样重试——唤醒期边缘层就回这些码。
    if (isTransientAuthError(err) && attempt < 12) {
      await new Promise(r => setTimeout(r, 5000))
      return check(attempt + 1)
    }
    error.value = err.message
    mode.value = 'error'
  }
}

function switchMode(next) {
  error.value = ''
  mode.value = next
}

async function submit() {
  if (busy.value) return
  error.value = ''
  if ((mode.value === 'setup' || mode.value === 'forgot') && password.value !== confirm.value) {
    error.value = '两次输入的口令不一致'
    return
  }
  busy.value = true
  try {
    if (mode.value === 'setup') await setupPassword(code.value.trim(), password.value, confirm.value)
    else if (mode.value === 'forgot') await resetPassword(code.value.trim(), password.value, confirm.value)
    else await loginWithPassword(password.value)
    code.value = ''; password.value = ''; confirm.value = ''
    mode.value = 'authed'
  } catch (err) {
    error.value = err.message
    if (err.code === 'ALREADY_CONFIGURED') mode.value = 'login'
    if (err.code === 'AUTH_NOT_CONFIGURED') mode.value = 'setup'
  } finally {
    busy.value = false
  }
}

const onUnauthorized = () => { password.value = ''; mode.value = 'login' }
onMounted(() => {
  check()
  window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
})
onUnmounted(() => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized))
</script>

<style scoped>
.login-page {
  min-height: 100vh; display: flex; align-items: center; justify-content: center;
  padding: 24px 16px; background: linear-gradient(160deg, #eef2ff 0%, #f8fafc 60%);
  box-sizing: border-box;
}
.login-card {
  width: 100%; max-width: 400px; background: #fff; border-radius: 16px;
  padding: 32px 28px; box-shadow: 0 12px 40px rgba(79, 70, 229, 0.12); box-sizing: border-box;
}
.login-brand { font-size: 22px; font-weight: 700; color: #4f46e5; margin: 0 0 4px; }
.login-sub { font-size: 14px; color: #64748b; margin: 0 0 24px; line-height: 1.6; }
.login-label { display: block; font-size: 14px; font-weight: 600; color: #334155; margin: 16px 0 6px; }
.login-input {
  width: 100%; height: 48px; font-size: 16px; padding: 0 14px; box-sizing: border-box;
  border: 1px solid #cbd5e1; border-radius: 10px; outline: none;
}
.login-button {
  width: 100%; height: 48px; margin-top: 24px; font-size: 16px; font-weight: 600;
  color: #fff; background: #6366f1; border: none; border-radius: 10px; cursor: pointer;
}
.login-button:disabled { opacity: 0.6; }
.login-link {
  display: block; margin: 16px auto 0; font-size: 14px; color: #6366f1;
  background: none; border: none; cursor: pointer; padding: 8px;
}
.login-error {
  margin-top: 16px; padding: 10px 14px; font-size: 14px; line-height: 1.5;
  color: #b91c1c; background: #fef2f2; border-radius: 10px;
}
.login-hint { font-size: 14px; color: #64748b; line-height: 1.6; margin: 8px 0 0; }
</style>
