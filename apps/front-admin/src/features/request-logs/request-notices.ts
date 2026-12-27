import { type RequestNoticeCode } from '@gateway/contracts/console-types'

type RequestNoticeDescription = {
  title: string
  effect: string
}

export const REQUEST_NOTICE_DESCRIPTIONS: Record<
  RequestNoticeCode,
  RequestNoticeDescription
> = {
  audio: {
    title: '音频未能转换',
    effect: '客户端协议无法承载该音频，已省略音频，其余内容照常送达。',
  },
  candidate_index: {
    title: '候选回答编号已修正',
    effect: '上游的回答编号缺失或重复，已重新编号，内容完整。',
  },
  citation: {
    title: '引用信息已修正或省略',
    effect: '上游的部分引用格式有误，正文不受影响。',
  },
  final_snapshot: {
    title: '结尾汇总与已发送内容不一致',
    effect: '已保留先前发送给客户的内容，忽略不一致的汇总。',
  },
  generated_file: {
    title: '生成文件的引用无效',
    effect: '缺少文件标识，该文件未能提供给客户，正文不受影响。',
  },
  image: {
    title: '图片未能转换',
    effect: '客户端协议无法承载该图片，已省略图片，其余内容照常送达。',
  },
  invalid_utf8: {
    title: '回答中有损坏的字符',
    effect: '损坏的字符已替换为占位符，其余内容完整。',
  },
  late_error: {
    title: '回答完成后上游又报错',
    effect: '回答已经完整，忽略了随后的错误，内容不受影响。',
  },
  logprobs: {
    title: '部分概率信息无效',
    effect: '已省略无效的 logprobs，正文不受影响。',
  },
  missing_end: {
    title: '上游没有发送结束标记',
    effect: '回答已生成完毕，网关补上了结束标记，内容不受影响。',
  },
  reasoning: {
    title: '思考内容格式异常',
    effect: '无法识别的思考内容未送达，正文不受影响。',
  },
  refusal: {
    title: '拒答内容格式异常',
    effect: '已转换为可读文本或省略无法读取的部分。',
  },
  repaired_event: {
    title: '流式数据不完整，已自动拼接',
    effect: '上游把数据拆断或缺少格式标记，已还原后送达。',
  },
  text: {
    title: '正文格式异常',
    effect: '上游正文不是标准文本，已转换为可读文本送达。',
  },
  tool_arguments: {
    title: '工具参数异常',
    effect: '工具调用的参数无效或前后不一致，该调用可能被省略。',
  },
  tool_identity: {
    title: '工具名称或编号异常',
    effect: '上游中途改变或缺少工具标识，已保留最先收到的标识。',
  },
  tool_index: {
    title: '工具调用序号重复',
    effect: '已为重复的工具调用重新编号，调用内容保留。',
  },
  trailing_event: {
    title: '回答结束后仍有多余数据',
    effect: '已忽略多余数据，回答内容不受影响。',
  },
  unknown_content: {
    title: '出现未知类型的内容',
    effect: '能读取的文字已送达，无法识别的部分被省略。',
  },
  unreadable_event: {
    title: '有数据无法读取',
    effect: '无法解析的片段已跳过，回答可能缺少少量内容。',
  },
  usage_conflict: {
    title: '上游用量不可信',
    effect: '上游报告的用量自相矛盾或超出上限，请与供应商账单核对。',
  },
  customer_unpriced: {
    title: '客户价格计算失败',
    effect: '本次请求未向客户收费，请修正该模型的客户售价公式。',
  },
  supplier_unpriced: {
    title: '供应商成本计算失败',
    effect: '客户扣费正常，但本次请求的成本与毛利不准确。',
  },
  request_fields_dropped: {
    title: '部分请求参数未转发',
    effect: '目标模型不支持以下参数，已去掉后继续请求。',
  },
}
