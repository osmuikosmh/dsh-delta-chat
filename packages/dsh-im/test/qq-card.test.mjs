import assert from 'node:assert/strict'
import test from 'node:test'

const { toOukEvent } = await import('../lib/adapter.js')
const { qqCardBlock } = await import('../lib/qq-card.js')

function eventOf(message = {}) {
  return {
    message: {
      key: 'qq:100|m1',
      chat: {
        key: 'qq:100|c1',
        bot: 'qq:100',
        ref: { id: 'c1', type: 'direct', name: '老板' },
      },
      sender: { id: 'u1', name: '小明' },
      text: '',
      time: 1700000000000,
      mentions: { self: false, all: false, users: [] },
      ...message,
    },
    source: { id: 'im-connector:bot-1', bot: 'qq:100', writable: true, store: 'all' },
    bot: { id: 'qq:100', platform: 'qq', adapterName: 'qq', selfId: 'bot-self' },
  }
}

function contentWith(...children) {
  return { type: 'message', attrs: {}, children }
}

test('QQ ARK cards are exposed as escaped XML and raw auth data is ignored', () => {
  const event = eventOf({
    text: '[分享]B站年度报告',
    content: contentWith(
      {
        type: 'raw',
        attrs: {
          platform: 'qq',
          type: 'ark',
          data: {
            ark_name: '图文H5',
            ark_type: 'tuwen',
            prompt: '[分享]B站年度报告',
            fields: {
              title: 'A & <B>',
              jump_url: 'https://example.com/?a=1&b=2',
              desc: '年度报告',
            },
          },
        },
        children: [],
      },
      {
        type: 'raw',
        attrs: {
          platform: 'qq',
          type: 'message_type:0',
          data: {
            id: 'ROBOT1.0_secret',
            message_scene: { ext: ['auth_token=SECRET'] },
          },
        },
        children: [],
      },
    ),
  })
  const mapped = toOukEvent(event, [])
  assert.match(mapped.message.text, /^\[分享\]B站年度报告\n\n\[QQ 卡片\]\n<qq-card /)
  assert.match(mapped.message.text, /<qq-card type="tuwen" name="图文H5" prompt="\[分享\]B站年度报告">/)
  assert.match(mapped.message.text, /<field name="title">A &amp; &lt;B&gt;<\/field>/)
  assert.match(mapped.message.text, /<field name="jump_url">https:\/\/example\.com\/\?a=1&amp;b=2<\/field>/)
  assert.match(mapped.message.text, /<field name="desc">年度报告<\/field>/)
  assert.doesNotMatch(mapped.message.text, /SECRET|auth_token/)
})

test('QQ unknown cards keep their available prompt and type', () => {
  const block = qqCardBlock({
    content: contentWith({
      type: 'raw',
      attrs: {
        platform: 'qq',
        type: 'ark',
        data: { ark_name: '', ark_type: 'unknown', prompt: '[聊天记录]' },
      },
      children: [],
    }),
  })
  assert.match(block, /<qq-card type="unknown" name="" prompt="\[聊天记录\]">/)
})

test('QQ cards without payload data are marked as unavailable instead of invented', () => {
  const event = eventOf({
    text: '[群机器人]请使用新版手机QQ进行查看。',
    content: contentWith({
      type: 'p',
      attrs: {},
      children: [{ type: 'text', attrs: { content: '[群机器人]请使用新版手机QQ进行查看。' }, children: [] }],
    }),
  })
  const mapped = toOukEvent(event, [])
  assert.match(mapped.message.text, /平台没有提供卡片正文/)
  assert.doesNotMatch(mapped.message.text, /<qq-card/)
})
