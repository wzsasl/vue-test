<script setup>
import { nextTick, ref, watch } from 'vue';
import { useChat } from './useChat';

const { visible, pending, streaming, status, error, send, stop } = useChat();

const text = ref('');
const inputEl = ref(null);
const listEl = ref(null);

async function submit() {
  const value = text.value.trim();
  if (!value || streaming.value) return;

  text.value = '';
  await nextTick();
  autoGrow();
  await send(value);
}

// Enter 发送，Shift + Enter 换行
function onKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submit();
  }
}

// 输入框高度跟着内容长
function autoGrow() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
}

// 新内容一出现就滚到底
watch(
  [pending, () => visible.value.length],
  async () => {
    await nextTick();
    if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight;
  },
);
</script>

<template>
  <main class="app">
    <header class="bar">
      <span class="dot" />
      <h1>最小对话</h1>
      <span class="meta">{{ status }}</span>
    </header>

    <section ref="listEl" class="list">
      <p v-if="!visible.length && !streaming" class="empty">
        发一条消息，看看流式返回长什么样
      </p>

      <div v-for="(m, i) in visible" :key="i" :class="['msg', m.role]">
        {{ m.content }}
      </div>

      <!-- 正在生成的那条：流式往里塞，生成完才落进 messages -->
      <div v-if="streaming" class="msg assistant">{{ pending }}</div>

      <!-- 错误单独显示，不混进对话上下文 -->
      <div v-if="error" class="msg assistant error">{{ error }}</div>
    </section>

    <form class="composer" @submit.prevent="submit">
      <textarea
        ref="inputEl"
        v-model="text"
        rows="1"
        placeholder="说点什么…（Enter 发送，Shift + Enter 换行）"
        @keydown="onKeydown"
        @input="autoGrow"
      />
      <button v-if="!streaming" type="submit" :disabled="!text.trim()">发送</button>
      <button v-else type="button" class="stop" @click="stop">停止</button>
    </form>
  </main>
</template>
