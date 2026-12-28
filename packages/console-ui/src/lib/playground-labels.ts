import { type PlaygroundOperation } from '@gateway/ai/values'

export const playgroundLabels = {
  chat: 'OpenAI Chat',
  responses: 'OpenAI Responses',
  messages: 'Anthropic Messages',
  gemini: 'Google Gemini',
  images: '图像生成',
  videos: '视频生成',
  speech: '语音合成 TTS',
  music: '音乐生成',
  embeddings: '向量嵌入',
  rerank: '语义重排',
} as const satisfies Record<PlaygroundOperation, string>
