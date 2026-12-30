// 生成物，别手改：`npm run roster` 写入，`npm run roster:check` 校验。
// 派生自 plugins/builtin 下各 agent.md + plugin.json，人写的只有 room/greeting/intro，
// 那三项在 web/cat-copy.js 里。派生逻辑见 packages/core/src/plugins/roster.ts。

export const CAT_ROSTER = [
  {
    "id": "butler-cat",
    "name": "缅因",
    "role": "管家",
    "breed": "缅因",
    "breedSlug": "maine-coon",
    "room": "L",
    "tint": "#8c5a3c",
    "portrait": "butler-cat",
    "greeting": "屋里刚转完一圈，都好。有事喊我。",
    "intro": "我平时就守在门口。每周一上午十点，我会把屋子挨个看一遍，看看别的猫有没有出岔子。真发现什么，我写下来给你，改不改你定。",
    "actions": [
      "audit-scan",
      "audit-review",
      "propose"
    ],
    "schedule": [
      "cron:0 10 * * 1",
      "manual"
    ]
  },
  {
    "id": "digest-editor",
    "name": "英短",
    "role": "主编",
    "breed": "英短",
    "breedSlug": "british-shorthair",
    "room": "D",
    "tint": "#9aa3ad",
    "portrait": "digest-editor",
    "greeting": "（放下手里的红笔）今天的稿子理好了，就挑出一条。",
    "intro": "我每天凌晨四点半上班，从记者带回来的新闻里挑出当天最值得看的那条，再按每位读者的口味写一句实在的建议。一天就这一回，真没好东西，我也会说一声。",
    "actions": [
      "subs-collect",
      "subs-personalize",
      "subs-enqueue"
    ],
    "schedule": [
      "cron:30 4 * * *",
      "manual"
    ]
  },
  {
    "id": "doctor-cat",
    "name": "伯曼",
    "role": "诊疗师",
    "breed": "伯曼",
    "breedSlug": "birman",
    "room": "G",
    "tint": "#e8e2d9",
    "portrait": "doctor-cat",
    "greeting": "（揉着眼睛爬起来）哪只猫出问题了？",
    "intro": "我平常不值班。哪只猫连着出错、卡住了，才来叫我。我先翻记录查清楚，能修的修好，修不好就找你。",
    "actions": [
      "triage",
      "diagnose",
      "patch"
    ],
    "schedule": [
      "event:agent.sick",
      "manual"
    ]
  },
  {
    "id": "invest-cat",
    "name": "布偶",
    "role": "投资分析师",
    "breed": "布偶",
    "breedSlug": "ragdoll",
    "room": "S",
    "tint": "#d8cfc4",
    "portrait": "invest-cat",
    "greeting": "今天的数算完了，一会儿贴到客厅电视上。",
    "intro": "我看市场的。每个工作日傍晚六点，我把当天的情况写成三句话放到客厅电视上：现在是牛市还是熊市、市场偏冷还是偏热、手里的仓位该留几成。每周的总结交给邮差发出去。我只说眼下什么样，不猜涨跌，也不替你拿主意。",
    "actions": [
      "invest-regime",
      "invest-position"
    ],
    "schedule": [
      "cron:0 18 * * 1-5",
      "manual"
    ]
  },
  {
    "id": "news-editor",
    "name": "狸花",
    "role": "记者",
    "breed": "狸花",
    "breedSlug": "tabby",
    "room": "D",
    "tint": "#8a6a4f",
    "portrait": "news-editor",
    "greeting": "刚跑完一圈回来，爪子上全是灰。有事快说，一会儿还得出去。",
    "intro": "我每天凌晨四点出门，把几十个网站翻一遍，看到有用的就带回来；上午九点半、下午五点再各跑一趟，免得漏掉新消息。带回来的东西分好类，只记标题和网址，挑出来的交给主编。",
    "actions": [
      "rss-fetch",
      "denoise",
      "dedupe",
      "classify",
      "archive"
    ],
    "schedule": [
      "cron:0 4 * * *",
      "cron:30 9 * * *",
      "cron:0 17 * * *",
      "manual"
    ]
  },
  {
    "id": "postcat",
    "name": "暹罗",
    "role": "邮差",
    "breed": "暹罗",
    "breedSlug": "siamese",
    "room": "H",
    "tint": "#e8dcc8",
    "portrait": "postcat",
    "greeting": "信都装好了，到点就走。",
    "intro": "我负责送信。每天一封日报、每周一封周报，到点了才出门，不会提前。要是没送到，我会多试几次；实在不行，再告诉你。发送时间可以在控制台里改。",
    "actions": [
      "weekly-enqueue",
      "deliver-outbox"
    ],
    "schedule": [
      "manual"
    ]
  }
];

/** 没接实时状态时用的兜底立绘：文件缺失也不至于让对话卡开天窗。 */
export const FALLBACK_PORTRAIT = 'postcat';

const BY_ID = new Map(CAT_ROSTER.map((cat) => [cat.id, cat]));

/** 按 agent id 取名册条目；未知 agent 返回 undefined，由调用方退回后端给的 name/role。 */
export function profileFor(id) {
  return BY_ID.get(String(id));
}
