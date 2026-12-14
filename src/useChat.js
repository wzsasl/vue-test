import { computed, ref } from 'vue';

const SYSTEM_PROMPT = '你是一个简洁的助手，回答控制在三句话以内。';

// 状态码 → 人话，别让用户对着 401 发呆
const STATUS_HINT = {
  401: 'API Key 无效或已过期',
  402: '账户余额不足',
  429: '请求太频繁，被限流了',
  504: '模型响应超时',
};

// 把一整套对话逻辑收成一个组合式函数：状态、流式解析、上下文维护、错误处理
export function useChat() {
  // 模型没有记忆，这个数组就是它的全部"记忆"：每轮都整份重发
  const messages = ref([{ role: 'system', content: SYSTEM_PROMPT }]);
  // 正在流式生成的回答，生成完才落进 messages
  const pending = ref('');
  const streaming = ref(false);
  const status = ref('就绪');
  const error = ref('');

  // 界面上只展示用户和助手的消息，system 是隐藏的人设设定
  const visible = computed(() => messages.value.filter((m) => m.role !== 'system'));

  let controller = null;

  function stop() {
    controller?.abort();
  }

  async function send(input) {
    const content = input.trim();
    if (!content || streaming.value) return;

    messages.value.push({ role: 'user', content });
    pending.value = '';
    error.value = '';
    streaming.value = true;
    status.value = '生成中…';
    controller = new AbortController();

    let reply = '';
    let sawDone = false; // 有没有收到 [DONE]，用来判断回答是否完整
    let sawUsage = false;
    let aborted = false;
    let failed = false;

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: messages.value, temperature: 0.7 }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const detail = await res.text();
        const hint = STATUS_HINT[res.status];
        throw new Error(hint ? `${hint}（${res.status}）` : `${res.status}：${detail}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        // 一次 read 可能切在一条消息中间，最后半截留着下一轮再拼
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6);

          if (data === '[DONE]') {
            sawDone = true;
            continue;
          }

          const chunk = JSON.parse(data);
          // 服务端在流中途出事时，会塞一条 { error } 进来
          if (chunk.error) throw new Error(chunk.error);

          const delta = chunk.choices?.[0]?.delta?.content;
          if (delta) {
            reply += delta;
            pending.value = reply;
          }

          if (chunk.usage) {
            sawUsage = true;
            status.value = `输入 ${chunk.usage.prompt_tokens} · 输出 ${chunk.usage.completion_tokens} token`;
          }
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        aborted = true;
      } else {
        failed = true;
        // 错误只显示，不写进 messages —— 别让报错污染上下文
        error.value = `出错了：${err.message}`;
      }
    } finally {
      controller = null;
      streaming.value = false;

      // 关键：模型这轮的回答也要进历史，下一轮才有上下文
      if (reply) messages.value.push({ role: 'assistant', content: reply });
      pending.value = '';

      if (aborted) status.value = '已停止';
      else if (failed) status.value = '就绪';
      else if (reply && !sawDone) status.value = '回答中断，内容可能不完整';
      else if (!sawUsage) status.value = '就绪';
    }
  }

  return { messages, visible, pending, streaming, status, error, send, stop };
}
