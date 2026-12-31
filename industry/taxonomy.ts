// 这个行业的分类体系：类别、标签词表、公司（主体）名录，以及防止张冠李戴的身份词典。
// 模型按这里的词表打标签，主题页（topics.json）按标签归类，筛选栏按类别分组。
// 换行业时：类别的 key 会出现在网址里（/all?category=…），上线后就不要再改；标签和名录可以随时增减。

/**
 * 网页上的类别（筛选栏、卡片角标、RSS 分类订阅）。key 是网址和接口里的身份，上线后不要改。
 * section 是日报里的分节标题（几个类别可以共用一节，按这里的顺序排）；guide 告诉结构抽取模型这一类收什么、
 * 和相邻类别的边界在哪（总的归类原则写在 prompts/structure.md 里）。
 * commentary 标出评论类（教程、观点）：日报写过的事又有评论类的后续报道，只占一行快讯（报道它的信源够多时除外）。
 * 没归上类的资料在日报里放进第一个 key 为 industry 的类别所在的节（没有就放最后一节）。
 * tagColor 是飞书推送卡片里跟在标题后面的这一类小标签的颜色（飞书 text_tag 的颜色名）。
 * feedLabel 是分类 RSS 标题里的名字（不写就用 label）。公开接口、RSS 和 MCP 里要把一类并进另一类发布，写在站点设置里（site/site.ts 的 PUBLIC_CATEGORIES）。
 */
export const CATEGORIES = [
  { key: "ai-models", tagColor: "indigo", label: "模型", feedLabel: "AI 模型", section: "模型发布/更新", guide: "模型本身的发布、版本、权重开放、能力或价格变化，以及既有榜单上的模型成绩。公布一次跑分不是发布新基准，也不是教程。" },
  { key: "ai-products", tagColor: "turquoise", label: "产品", feedLabel: "AI 产品", section: "产品发布/更新", guide: "可使用的 AI 产品、功能、应用、工具、API、平台和工程组件的发布更新。模型厂商发布的推理框架、算子库、硬件适配组件仍是产品，不能因为厂商名归成模型。" },
  { key: "industry", tagColor: "orange", label: "行业", feedLabel: "行业动态", section: "行业动态", guide: "已发生的公司经营、融资并购、人事、合作、诉讼、政策、真实安全事故及调查进展。新闻由当事人发帖、带有态度，也不因此变成观点。" },
  { key: "paper", tagColor: "violet", label: "论文", feedLabel: "论文", section: "论文研究", guide: "以新研究方法、实验设计与发现为核心的论文、技术报告、新基准或研究数据集。系统性红队实验属于研究；既有榜单成绩归模型，真实事故的新闻调查归行业。" },
  { key: "tip", tagColor: "green", label: "教程", section: "技巧与观点", guide: "读者可以照着使用的方法、提示词、工具用法、工程实践复盘与技术讲解。重点是可复用的做法；单纯发布工具归产品，只有态度和预测而无做法归观点。", commentary: true },
  { key: "opinion", tagColor: "purple", label: "观点", section: "技巧与观点", guide: "重点是作者的解释、判断、主张、预测、评论或访谈观点。讨论市场不自动归行业，作者是名人不自动归观点。", commentary: true },
] as const satisfies ReadonlyArray<{ key: string; tagColor: string; label: string; feedLabel?: string; section: string; guide: string; commentary?: true }>;

/**
 * 这个行业最受关注的一类发布（AI 行业是新模型）：日报报头的“N 个新模型”、改分类后修订已出的报告都按它数。
 * category 是类别，tag 是标签，两者都对上才算；unit 接在数字后面。
 * leadCategory 可不填：这类发布常由另一类报道领头时写那一类（AI 行业是产品帖先发新模型），
 * 同一件事另有官方的发布报道，日报就把它算进发布；不填就不这样对齐。
 * 没有这样一类的行业设成 null，报头就不显示这个数。
 */
export const RELEASE: { category: string; tag: string; unit: string; leadCategory?: string } | null = { category: "ai-models", tag: "模型发布", unit: "个新模型", leadCategory: "ai-products" };

/** 周报月报的总述可以直接写、不必在报道里找到出处的行业通用词（小写）。站名会自动算进去。 */
export const PLAIN_TERMS: readonly string[] = ["ai", "api", "llm", "gpu", "agi", "ceo", "ipo"];

/**
 * 内容理解一步给每篇资料判的“内容类型”（写在 prompts/content-understanding.md 里，改了类型要同步改那份提示词）。
 * 评分提示词（prompts/selection-score.md）按类型给五个维度不同的权重。
 */
export const ITEM_TYPES = ["model_release", "product_launch", "tool_or_prompt", "research_paper", "industry_event", "opinion_analysis", "tutorial_explainer"] as const;

// ── 标签词表 ────────────────────────────────────────────────────────────────────────────

/** 每篇资料的第一个标签必须是这些“分类标签”之一。 */
export const CATEGORY_TAGS = [
  "产品更新", "模型发布", "论文/研究", "开源/仓库", "教程/实践", "现象/趋势", "大佬观点", "评测/基准", "安全/对齐", "行业动态", "政策/监管",
  "非AI/通用工具", "其他",
] as const;

/** 可选的主题标签。 */
export const TOPIC_TAGS = [
  "Agent", "编码", "推理", "多模态", "语音", "视频", "图像生成", "RAG", "端侧", "数据/训练", "搜索", "部署/工程", "开源生态", "具身智能", "MCP/工具调用",
] as const;

/** 可选的实体标签（公司、机构、平台）。 */
export const ENTITY_TAGS = ["OpenAI", "Anthropic", "DeepSeek", "DeepMind", "Google", "Meta", "Microsoft", "xAI", "Hugging Face", "GitHub", "arXiv"] as const;

/** 模型常写的近义词，统一成词表里的写法。 */
export const TAG_SYNONYMS: Readonly<Record<string, string>> = {
  "教程/玩法": "教程/实践", "技巧/最佳实践": "教程/实践", "合作/生态": "行业动态", "融资/收购": "行业动态", "公司动态": "行业动态",
  合作: "行业动态", 生态: "行业动态", 融资: "行业动态", 收购: "行业动态", 投资: "行业动态", 并购: "行业动态",
  政策: "政策/监管", 监管: "政策/监管", 法规: "政策/监管", 安全: "安全/对齐", 对齐: "安全/对齐",
  论文: "论文/研究", 研究: "论文/研究", paper: "论文/研究", papers: "论文/研究",
  "open-source": "开源/仓库", 开源: "开源/仓库", 仓库: "开源/仓库", repo: "开源/仓库",
  教程: "教程/实践", 玩法: "教程/实践", 指南: "教程/实践", 技巧: "教程/实践", 最佳实践: "教程/实践", 实践: "教程/实践",
  产品: "产品更新", 更新: "产品更新", 发布: "模型发布", 模型: "模型发布", 趋势: "现象/趋势", 现象: "现象/趋势", 观点: "大佬观点",
  视频生成: "视频", 非ai: "非AI/通用工具", "non-ai": "非AI/通用工具", 通用工具: "非AI/通用工具", 工程工具: "非AI/通用工具",
  安全扫描: "非AI/通用工具", devops: "非AI/通用工具", 行业: "行业动态", 动态: "行业动态",
};

/** 网页前端展示的标签名：把内部斜杠写法换成自然短词，null 表示不对读者展示（存储、接口与后台仍保留原标签）。 */
export const TAG_DISPLAY: Readonly<Record<string, string | null>> = {
  "论文/研究": "论文",
  "开源/仓库": "开源",
  "教程/实践": "教程",
  "现象/趋势": "趋势",
  "评测/基准": "评测",
  "安全/对齐": "安全",
  "政策/监管": "政策",
  "数据/训练": "数据与训练",
  "部署/工程": "工程部署",
  "MCP/工具调用": "MCP 与工具调用",
  "非AI/通用工具": null,
};

// ── 公司与主体 ──────────────────────────────────────────────────────────────────────────

/**
 * 公司主题：id → 显示名、卡片上显示的标签（null 表示只用 entity:<id> 归类）、别名。
 * aliases 给结构抽取模型看；orgNames 是这家公司发消息时开头用的组织名（公司、实验室、团队），
 * 在它自己的主题页上读者知道说的是谁，可以省去；otherNames 是公司的其他称呼（官方账号名、子品牌）；
 * ownerOnly 表示只用于信源官方身份与主体名识别，不拼入结构抽取提示词（避免改变提示词哈希或膨胀 subjects 词表）。
 * 所有这些名字都用来认出说的是哪家公司，比如把事实的主体对到发布方。
 */
export const ENTITIES: Record<string, { name: string; displayTag: string | null; aliases: string[]; orgNames?: string[]; otherNames?: string[]; ownerOnly?: true }> = {
  "world-labs": { name: "World Labs", displayTag: null, aliases: ["World Labs"] },
  "thinking-machines": { name: "Thinking Machines Lab", displayTag: null, aliases: ["Thinking Machines"], orgNames: ["Thinking Machines Lab", "Thinking Machines"] },
  amd: { name: "AMD", displayTag: null, aliases: ["AMD", "Advanced Micro Devices"] },
  openai: { name: "OpenAI", displayTag: "OpenAI", aliases: ["OpenAI", "ChatGPT", "Sora", "Codex", "GPT"], orgNames: ["OpenAI"], otherNames: ["OpenAI Developers"] },
  anthropic: { name: "Anthropic", displayTag: "Anthropic", aliases: ["Anthropic", "Claude"], orgNames: ["Anthropic"], otherNames: ["Claude Code", "Claude Devs"] },
  google: { name: "Google", displayTag: "Google", aliases: ["Google", "DeepMind", "Gemini", "谷歌"], orgNames: ["Google DeepMind", "Google Research", "Google", "DeepMind", "谷歌"], otherNames: ["Google AI", "Google AI DEV", "Google Labs", "Google Cloud", "Google Gemini", "Google Antigravity", "Gemini Notebook", "谷歌 DeepMind"] },
  deepseek: { name: "DeepSeek", displayTag: "DeepSeek", aliases: ["DeepSeek", "深度求索"], orgNames: ["DeepSeek", "深度求索"] },
  qwen: { name: "千问 Qwen", displayTag: null, aliases: ["Qwen", "通义", "阿里"], orgNames: ["通义千问", "通义实验室", "阿里巴巴", "阿里云", "阿里", "Qwen Team", "Qwen", "Alibaba"], otherNames: ["千问", "千问APP", "千问APP（阿里）", "千问创作", "HappyWan", "通义万相", "Alibaba_Qwen", "Alibaba Cloud"] },
  kimi: { name: "月之暗面 / Kimi", displayTag: null, aliases: ["Kimi", "月之暗面", "Moonshot", "Kimi / 月之暗面"], orgNames: ["Moonshot AI", "月之暗面", "Kimi"] },
  minimax: { name: "MiniMax", displayTag: null, aliases: ["MiniMax", "海螺"], orgNames: ["MiniMax", "稀宇科技"], otherNames: ["Hailuo_AI", "MiniMax Design", "MiniMax Design (H3)", "海螺AI"] },
  zhipu: { name: "智谱 GLM", displayTag: null, aliases: ["智谱", "GLM", "Z.ai"], orgNames: ["智谱AI", "智谱", "Zhipu AI", "Z.ai"], otherNames: ["Zhipu"] },
  xai: { name: "xAI", displayTag: "xAI", aliases: ["xAI", "Grok"], orgNames: ["SpaceX Super Intelligence", "SpaceXAI", "SpaceXSI", "xAI"], otherNames: ["Grok Bot"] },
  meta: { name: "Meta", displayTag: "Meta", aliases: ["Meta", "Llama"], orgNames: ["Meta Superintelligence Labs", "Meta AI", "Meta"], otherNames: ["AI at Meta", "Muse"] },
  microsoft: { name: "Microsoft", displayTag: "Microsoft", aliases: ["Microsoft", "微软", "Copilot"], orgNames: ["Microsoft Research", "Microsoft AI", "Microsoft", "微软"] },
  nvidia: { name: "NVIDIA", displayTag: null, aliases: ["NVIDIA", "英伟达"], orgNames: ["NVIDIA", "英伟达"] },
  "hugging-face": { name: "Hugging Face", displayTag: "Hugging Face", aliases: ["Hugging Face"], orgNames: ["Hugging Face", "HuggingFace"] },
  cursor: { name: "Cursor", displayTag: null, aliases: ["Cursor", "Anysphere"], orgNames: ["Cursor"] },
  openrouter: { name: "OpenRouter", displayTag: null, aliases: ["OpenRouter"], orgNames: ["OpenRouter"] },
  "ant-group": { name: "蚂蚁集团 / 百灵", displayTag: null, ownerOnly: true, aliases: ["蚂蚁集团", "蚂蚁百灵", "Ant Ling", "inclusionAI"], orgNames: ["蚂蚁集团", "蚂蚁百灵", "Ant Group", "Ant Ling", "inclusionAI"], otherNames: ["百灵大模型", "Ant Ling (蚂蚁百灵)", "蚂蚁灵波", "Robbyant"] },
  tencent: { name: "腾讯混元", displayTag: null, ownerOnly: true, aliases: ["腾讯", "腾讯混元", "Tencent", "Hunyuan"], orgNames: ["腾讯", "腾讯混元", "腾讯混元团队", "Tencent", "Tencent Hunyuan", "Tencent-Hunyuan"], otherNames: ["腾讯元宝", "WorkBuddy", "Tencent WorkBuddy"] },
  bytedance: { name: "字节跳动 / 豆包", displayTag: null, ownerOnly: true, aliases: ["字节跳动", "豆包", "ByteDance", "Doubao"], orgNames: ["字节跳动", "ByteDance", "ByteDance Seed", "字节 Seed"], otherNames: ["豆包工作", "火山引擎", "Volcengine", "TRAE"] },
  baidu: { name: "百度文心", displayTag: null, ownerOnly: true, aliases: ["百度", "文心", "Baidu", "ERNIE"], orgNames: ["百度", "百度集团", "Baidu", "Baidu Inc."], otherNames: ["百度智能云", "文心一言", "Apollo Go"] },
  stepfun: { name: "阶跃星辰", displayTag: null, ownerOnly: true, aliases: ["阶跃星辰", "StepFun"], orgNames: ["阶跃星辰", "StepFun"], otherNames: ["阶跃星辰 (StepFun)"] },
  openbmb: { name: "面壁智能", displayTag: null, ownerOnly: true, aliases: ["面壁智能", "OpenBMB", "MiniCPM"], orgNames: ["面壁智能", "OpenBMB", "北京面壁智能科技股份有限公司"] },
  xiaomi: { name: "小米 MiMo", displayTag: null, ownerOnly: true, aliases: ["小米", "Xiaomi", "MiMo"], orgNames: ["小米", "Xiaomi", "Xiaomi MiMo", "小米 MiMo"] },
  kling: { name: "可灵 Kling", displayTag: null, ownerOnly: true, aliases: ["可灵", "Kling AI", "快手"], orgNames: ["可灵AI", "可灵", "Kling AI", "Kling", "快手", "Kuaishou"] },
  meituan: { name: "美团 LongCat", displayTag: null, ownerOnly: true, aliases: ["美团", "Meituan", "LongCat"], orgNames: ["美团", "Meituan", "Meituan LongCat", "美团 LongCat"], otherNames: ["龙猫LongCat（美团）", "龙猫 LongCat"] },
  sensetime: { name: "商汤 SenseTime", displayTag: null, ownerOnly: true, aliases: ["商汤", "商汤科技", "SenseTime"], orgNames: ["商汤科技", "商汤", "SenseTime"] },
  shengshu: { name: "生数科技 / Vidu", displayTag: null, ownerOnly: true, aliases: ["生数科技", "Vidu", "Shengshu"], orgNames: ["生数科技", "Shengshu"] },
  sandai: { name: "三呆科技", displayTag: null, ownerOnly: true, aliases: ["三呆科技", "Sand.ai"], orgNames: ["三呆科技", "Sand.ai"] },
  kunlun: { name: "昆仑万维", displayTag: null, ownerOnly: true, aliases: ["昆仑万维", "Kunlun", "Skywork"], orgNames: ["昆仑万维", "Kunlun", "天工"], otherNames: ["SkyProduction"] },
  xiaohongshu: { name: "小红书技术", displayTag: null, ownerOnly: true, aliases: ["小红书", "REDtech", "Xiaohongshu"], orgNames: ["小红书", "小红书技术团队", "REDtech"] },
  jingdong: { name: "京东 JoyAI", displayTag: null, ownerOnly: true, aliases: ["京东", "JoyAI"], orgNames: ["京东", "京东科技", "JD.com", "JoyAI"] },
  mistral: { name: "Mistral AI", displayTag: null, ownerOnly: true, aliases: ["Mistral", "Mistral AI"], orgNames: ["Mistral AI", "Mistral"] },
  cohere: { name: "Cohere", displayTag: null, ownerOnly: true, aliases: ["Cohere", "Cohere Labs"], orgNames: ["Cohere", "Cohere Labs"] },
  perplexity: { name: "Perplexity", displayTag: null, ownerOnly: true, aliases: ["Perplexity"], orgNames: ["Perplexity", "Perplexity AI"] },
  elevenlabs: { name: "ElevenLabs", displayTag: null, ownerOnly: true, aliases: ["ElevenLabs"], orgNames: ["ElevenLabs"] },
  suno: { name: "Suno", displayTag: null, ownerOnly: true, aliases: ["Suno"], orgNames: ["Suno", "Suno AI"] },
  midjourney: { name: "Midjourney", displayTag: null, ownerOnly: true, aliases: ["Midjourney"], orgNames: ["Midjourney"] },
  cognition: { name: "Cognition", displayTag: null, ownerOnly: true, aliases: ["Cognition", "Devin"], orgNames: ["Cognition", "Cognition AI", "Cognition Labs"] },
  "luma-ai": { name: "Luma AI", displayTag: null, ownerOnly: true, aliases: ["Luma AI", "Luma Labs"], orgNames: ["Luma AI", "Luma Labs"] },
  pixverse: { name: "PixVerse", displayTag: null, ownerOnly: true, aliases: ["PixVerse"], orgNames: ["PixVerse"] },
  manus: { name: "Manus", displayTag: null, ownerOnly: true, aliases: ["Manus"], orgNames: ["Manus", "Manus AI"] },
  "figure-ai": { name: "Figure AI", displayTag: null, ownerOnly: true, aliases: ["Figure AI"], orgNames: ["Figure AI"] },
  "physical-intelligence": { name: "Physical Intelligence", displayTag: null, ownerOnly: true, aliases: ["Physical Intelligence"], orgNames: ["Physical Intelligence"] },
  unitree: { name: "宇树 Unitree", displayTag: null, ownerOnly: true, aliases: ["宇树", "宇树科技", "Unitree"], orgNames: ["宇树科技", "宇树", "Unitree", "Unitree Robotics"] },
  "safe-superintelligence": { name: "Safe Superintelligence", displayTag: null, ownerOnly: true, aliases: ["Safe Superintelligence"], orgNames: ["Safe Superintelligence"] },
  waymo: { name: "Waymo", displayTag: null, ownerOnly: true, aliases: ["Waymo"], orgNames: ["Waymo"] },
  amazon: { name: "Amazon / AWS", displayTag: null, ownerOnly: true, aliases: ["Amazon", "AWS", "亚马逊"], orgNames: ["Amazon", "AWS", "Amazon Web Services", "亚马逊"] },
  apple: { name: "Apple", displayTag: null, ownerOnly: true, aliases: ["Apple", "苹果"], orgNames: ["Apple", "苹果"] },
};

// These legacy company slugs identify individual products. When a different actor
// is on record, a third-party article needs independent evidence of the product.
export const PRODUCT_TOPICS: Record<string, string[]> = { cursor: ["Grok Build"], kling: [] };

// Extra product names belong to topic browsing only, not to grouping or prompt identity.
export const TOPIC_IDENTITIES: Record<string, string[]> = {
  bytedance: ["字节", "Seedance", "Seedream", "Volcano Engine", "字节跳动火山引擎"],
  tencent: ["混元"],
  stepfun: ["Step Plan"],
  "ant-group": ["inclusionAI（蚂蚁）", "inclusionAI（蚂蚁集团 Venus Team）", "Ant Group Bailing"],
  apple: ["Apple Machine Learning Research", "Apple ML Research", "MacBook", "iPhone", "Apple Intelligence"],
  amazon: ["Amazon Science", "Amazon Web Services team"],
  baidu: ["百度文心团队"],
  xiaohongshu: ["小红书 Dots 团队", "小红书 RedRSI 团队", "小红书大模型基建部（RAI Studio）"],
  openbmb: ["面壁智能 OpenBMB", "MiniCPM-V 团队"],
};

/**
 * 身份词典：摘要和标题里出现的公司，必须在原文里也出现过，否则退回原标题、丢掉摘要（防止模型张冠李戴）。
 * 行业没有这个问题时可以留空数组。
 */
export const IDENTITY_LEXICON: ReadonlyArray<{ id: string; name: string; patterns: RegExp[] }> = [
  { id: "openai", name: "OpenAI", patterns: [/openai|chatgpt|\bgpt-?[o\d]|\bsora\b|\bcodex\b/i] },
  { id: "anthropic", name: "Anthropic", patterns: [/anthropic|\bclaude\b/i, /\b(?:opus|sonnet|haiku)\s*\d+(?:[.\-]\d+)*\b/i, /\bfable\s*\d+(?:[.\-]\d+)*\b|\bmythos\b/i] },
  { id: "google", name: "Google / Gemini", patterns: [/google|deepmind|\bgemini\b|notebooklm|\bveo\s?\d|\bAlphaFold\b|\bAMIE\b/i] },
  { id: "deepseek", name: "DeepSeek", patterns: [/deepseek|深度求索/i] },
  { id: "xai", name: "xAI / Grok", patterns: [/\bxai\b|\bgrok\b/i] },
  { id: "meta", name: "Meta / Llama", patterns: [/\bMeta\b/, /\bmeta\s?ai\b|\bllama\b/i] },
  { id: "microsoft", name: "Microsoft / Copilot", patterns: [/microsoft|copilot|微软/i] },
  { id: "nvidia", name: "NVIDIA", patterns: [/nvidia|英伟达|\bnemotron\b|\bnemo\b|\bblackwell\b|\brubin(?:\s+ultra)?\b|\bcuda\b/i] },
  { id: "qwen", name: "千问 Qwen", patterns: [/\bqwen|通义|千问/i] },
  { id: "hugging-face", name: "Hugging Face", patterns: [/hugging\s?face/i] },
  { id: "cursor", name: "Cursor", patterns: [/\bCursor\b/] },
  { id: "kimi", name: "月之暗面 / Kimi", patterns: [/\bkimi\b|月之暗面|\bmoonshot\s?ai\b/i] },
  { id: "openrouter", name: "OpenRouter", patterns: [/openrouter/i] },
  { id: "minimax", name: "MiniMax", patterns: [/minimax/i] },
  { id: "zhipu", name: "智谱 GLM", patterns: [/智谱|\bglm-?[4-9]/i] },
  { id: "hunyuan", name: "腾讯混元", patterns: [/混元|hunyuan/i] },
  { id: "doubao", name: "字节豆包", patterns: [/豆包|doubao|字节跳动|bytedance/i] },
  { id: "mistral", name: "Mistral", patterns: [/mistral/i] },
  { id: "perplexity", name: "Perplexity", patterns: [/\bPerplexity\b/] },
  { id: "runway", name: "Runway", patterns: [/\brunway\b/i] },
  { id: "suno", name: "Suno", patterns: [/\bsuno\b/i] },
  { id: "midjourney", name: "Midjourney", patterns: [/midjourney/i] },
  { id: "stability-ai", name: "Stability AI", patterns: [/stability\s?ai/i] },
  { id: "elevenlabs", name: "ElevenLabs", patterns: [/eleven\s?labs/i] },
  { id: "vllm", name: "vLLM", patterns: [/\bvllm\b/i] },
  { id: "ollama", name: "Ollama", patterns: [/\bollama\b/i] },
  { id: "windsurf", name: "Windsurf", patterns: [/windsurf/i] },
  { id: "devin", name: "Devin", patterns: [/\bdevin\b/i] },
  { id: "manus", name: "Manus", patterns: [/\bmanus\b/i] },
  { id: "apple", name: "Apple AI", patterns: [/\bapple\s?(intelligence|silicon|ai)\b|苹果(智能|\s?AI)/i] },
  { id: "amazon", name: "Amazon / AWS", patterns: [/amazon|\baws\b|亚马逊/i] },
  { id: "baidu", name: "百度文心", patterns: [/百度|baidu|文心|\bernie\s?bot\b/i] },
  { id: "world-labs", name: "World Labs", patterns: [/\bworld\s?labs\b/i] },
  { id: "thinking-machines", name: "Thinking Machines Lab", patterns: [/\bthinking\s?machines(?:\s+lab)?\b/i] },
  { id: "amd", name: "AMD", patterns: [/\bAMD\b|advanced\s+micro\s+devices/i] },
];

/** 这些域名上的文章，发布方就是对应的公司（托管平台如 GitHub、arXiv 不算）。 */
export const PUBLISHER_DOMAINS: ReadonlyArray<{ entityId: string; domains: readonly string[] }> = [
  { entityId: "openai", domains: ["openai.com"] },
  { entityId: "anthropic", domains: ["anthropic.com", "claude.com"] },
  { entityId: "google", domains: ["deepmind.google", "ai.google", "blog.google"] },
  { entityId: "deepseek", domains: ["deepseek.com"] },
  { entityId: "xai", domains: ["x.ai"] },
  { entityId: "meta", domains: ["ai.meta.com"] },
  { entityId: "microsoft", domains: ["microsoft.com"] },
  { entityId: "nvidia", domains: ["nvidia.com"] },
  { entityId: "qwen", domains: ["qwen.ai"] },
  { entityId: "cursor", domains: ["cursor.com"] },
  { entityId: "openrouter", domains: ["openrouter.ai"] },
];

/** 原文里的这些写法也算提到了对应公司。 */
export const IDENTITY_CONTEXT_ALIASES: ReadonlyArray<{ entityId: string; pattern: RegExp }> = [
  { entityId: "meta", pattern: /@AIatMeta\b/i },
  { entityId: "zhipu", pattern: /\bZhipu(?:\s+AI\b|['’]s\b)/i },
];

/**
 * 行业事件聚簇词表（注入共享引擎 packages/backend/src/events/signature.ts）。
 * 保持零 @aihot/* 反向依赖（@aihot/contracts 依赖 @aihot/industry），换行业时仅改此处配置即可。
 */
export const GROUPING_PACK = {
  entities: [
    { id: "openai", pattern: /openai|chatgpt|\bgpt[- ]?[o\d]|\bsora\b|\bcodex\b|\baltman\b|奥尔?特曼|\bastra\b|\bsol\b(?![-_](?:h\d|pi|exec|bench)|\s+bench\b)/i },
    { id: "anthropic", pattern: /anthropic|\bclaude\b|\b(?:opus|sonnet|haiku)\s*\d|\bfable\b|\bmythos\b|\bamodei\b|阿莫迪/i },
    { id: "google", pattern: /google|deepmind|\bgemini\b|谷歌|notebooklm|\bveo\s?\d|alphafold|nano\s*banana|antigravity|\bargon\b|\bneon\b|\bcarbon\b(?=\s*(?:成本|定价|推理|发布|上线|版|模型))/i },
    { id: "deepseek", pattern: /deepseek|深度求索/i },
    { id: "qwen", pattern: /\bqwen|通义|千问|alibaba|阿里云|阿里巴巴|阿里/i },
    { id: "kimi", pattern: /\bkimi\b|月之暗面|\bmoonshot\b/i },
    { id: "minimax", pattern: /minimax|海螺|hailuo|稀宇科技/i },
    { id: "zhipu", pattern: /智谱|\bglm[- ]?[3-9]|\bz\.ai\b|zhipu/i },
    { id: "xai", pattern: /\bxai\b|\bgrok\b/i },
    { id: "meta", pattern: /\bmeta\b|\bllama\b|扎克伯格|zuckerberg|\bmuse\b/i },
    { id: "microsoft", pattern: /microsoft|copilot|微软/i },
    { id: "nvidia", pattern: /nvidia|英伟达|nemotron|blackwell|rubin|\bcuda\b|黄仁勋|jensen\s+huang/i },
    { id: "hugging-face", pattern: /hugging\s?face/i },
    { id: "cursor", pattern: /\bcursor\b|anysphere/i },
    { id: "openrouter", pattern: /openrouter/i },
    { id: "ant-group", pattern: /蚂蚁|inclusionai|百灵|ant\s*(?:group|ling)/i },
    { id: "tencent", pattern: /腾讯|tencent|混元|hunyuan|元宝|workbuddy/i },
    { id: "bytedance", pattern: /字节跳动|豆包|bytedance|doubao|火山引擎|volcengine|\btrae\b|seedance/i },
    { id: "baidu", pattern: /百度|baidu|文心|\bernie\b/i },
    { id: "stepfun", pattern: /阶跃星辰|stepfun|\bstep[- ]?[2-9]\b/i },
    { id: "openbmb", pattern: /面壁智能|openbmb|minicpm/i },
    { id: "xiaomi", pattern: /小米|xiaomi|\bmimo\b/i },
    { id: "kling", pattern: /可灵|\bkling\b|快手|kuaishou/i },
    { id: "meituan", pattern: /美团|meituan|longcat|龙猫/i },
    { id: "mistral", pattern: /mistral/i },
    { id: "perplexity", pattern: /perplexity/i },
    { id: "apple", pattern: /\bapple\b|苹果/i },
    { id: "amazon", pattern: /\bamazon\b|\baws\b|亚马逊/i },
    { id: "huawei", pattern: /华为|huawei|昇腾|ascend/i },
    { id: "ibm", pattern: /\bibm\b|granite/i },
    { id: "tesla", pattern: /\btesla\b|特斯拉/i },
    { id: "spacex", pattern: /\bspacex\b|马斯克|musk/i },
    { id: "pixverse", pattern: /pixverse/i },
    { id: "openclaw", pattern: /openclaw/i },
    { id: "unitree", pattern: /宇树|unitree/i },
    { id: "vercel", pattern: /vercel/i },
    { id: "manus", pattern: /\bmanus\b/i },
    { id: "ollama", pattern: /\bollama\b/i },
    { id: "vllm", pattern: /\bvllm\b/i },
    { id: "sglang", pattern: /\bsglang\b/i },
    { id: "goodfire", pattern: /\bgoodfire\b/i },
    { id: "nsa", pattern: /\bnsa\b|国家安全局/i },
    { id: "coreweave", pattern: /\bcoreweave\b/i },
    { id: "artificial-analysis", pattern: /artificial\s*analysis/i },
    { id: "amd", pattern: /\bamd\b/i },
    { id: "cohere", pattern: /\bcohere\b/i },
    { id: "elevenlabs", pattern: /eleven\s?labs/i },
    { id: "suno", pattern: /\bsuno\b/i },
    { id: "midjourney", pattern: /midjourney/i },
    { id: "cognition", pattern: /\bcognition\b|\bdevin\b/i },
    { id: "luma-ai", pattern: /luma\s?ai|luma\s?labs/i },
    { id: "waymo", pattern: /\bwaymo\b/i },
    { id: "world-labs", pattern: /world\s*labs/i },
    { id: "thinking-machines", pattern: /thinking\s*machines/i },
    { id: "together-ai", pattern: /together\s*ai/i },
    { id: "databricks", pattern: /\bdatabricks\b/i },
    { id: "meshy", pattern: /\bmeshy\b/i },
    { id: "tripo", pattern: /\btripo\b/i },
    { id: "higgsfield", pattern: /\bhiggsfield\b/i },
    { id: "sensetime", pattern: /\bsensetime\b|商汤|sensenova/i },
    { id: "ai2", pattern: /\bai2\b|allen\s*ai|\ballenai\b|\bolmo\b/i },
    { id: "arena", pattern: /\blmarena\b|\barena\.ai\b|\barena\b/i },
    { id: "typesafe", pattern: /\btypesafe\b|\bjev\b/i },
  ],
  productFamilies: [
    "gpt",
    "claude(?:\\s+(?:code|opus|sonnet|haiku|fable|mythos))?",
    "opus",
    "sonnet",
    "haiku",
    "fable",
    "mythos",
    "gemini",
    "veo",
    "gemma",
    "medgemma",
    "nano\\s+banana",
    "deepseek(?:-?(?:chat|reasoner|coder|ocr))?",
    "qwen",
    "glm",
    "kimi",
    "minimax",
    "minicpm",
    "longcat(?:-?flash(?:-?thinking)?)?",
    "grok(?:\\s+bot)?",
    "llama",
    "mistral",
    "codex",
    "sora",
    "openclaw",
    "step",
    "mimo",
    "kling",
    "hunyuan",
    "ernie",
    "doubao",
    "pixverse",
    "granite",
    "vidu",
    "seedance",
    "flux",
    "muse(?:\\s+ember)?",
  ],
  familyAliases: {
    opus: "claude-opus",
    sonnet: "claude-sonnet",
    haiku: "claude-haiku",
    fable: "claude-fable",
    mythos: "claude-mythos",
    "deepseek-chat": "deepseek",
    "deepseek-reasoner": "deepseek",
    "longcat-flash": "longcat",
    "longcat-flash-thinking": "longcat",
  },
  ambiguousBareFamilies: ["step"],
  hostSurfaces: [
    /\b(antigravity|robotics|notebooklm|gemini\s+(?:app|mac|tasks|flow)|google\s+(?:search|flow|labs|pics|photos)|claude\s+(?:code|cowork)|chatgpt\s+(?:work|mac|ios)|codex|capture)\b/gi,
  ],
  benchmarks: [
    { id: "code-arena", pattern: /\bcode\s*arena\b|webdev\s*arena/i },
    { id: "design-arena", pattern: /\bdesign\s*arena\b/i },
    { id: "vision-arena", pattern: /\bvision\s*arena\b/i },
    { id: "image-edit-arena", pattern: /image\s*edit(?:ing)?\s*arena|单图编辑|图像编辑榜/i },
    { id: "text-to-image-arena", pattern: /text[- ]to[- ]image\s*arena|文生图榜/i },
    { id: "video-arena", pattern: /\bvideo\s*arena\b/i },
    { id: "search-arena", pattern: /\bsearch\s*arena\b/i },
    { id: "aa-intelligence-index", pattern: /intelligence\s*index|智能指数/i },
    { id: "aa-coding-agent-index", pattern: /coding\s*agent\s*index/i },
    { id: "swe-bench", pattern: /\bswe[- ]?bench\b/i },
    { id: "terminal-bench", pattern: /\bterminal[- ]?bench\b/i },
    { id: "arc-agi", pattern: /\barc[- ]?agi\b/i },
    { id: "livecodebench", pattern: /\blivecodebench\b/i },
    { id: "gpqa", pattern: /\bgpqa\b/i },
  ],
  researchOrgs: ["idc", "counterpoint", "gartner", "canalys", "omdia", "forrester", "trendforce", "信通院", "caict"],
  rollingUrlPrefixes: [
    "https://docs.deepseek.com/updates",
    "https://api-docs.deepseek.com/updates",
    "https://cursor.com/changelog",
    "https://www.cursor.com/changelog",
    "https://docs.anthropic.com/en/release-notes",
    "https://platform.openai.com/docs/changelog",
    "https://ai.google.dev/gemini-api/docs/changelog",
  ],
} as const satisfies {
  readonly entities: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }>;
  readonly productFamilies: readonly string[];
  readonly familyAliases?: Readonly<Record<string, string>>;
  readonly ambiguousBareFamilies?: readonly string[];
  readonly hostSurfaces: readonly RegExp[];
  readonly benchmarks: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }>;
  readonly researchOrgs: readonly string[];
  readonly rollingUrlPrefixes: readonly string[];
};
