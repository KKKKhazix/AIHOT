// 英文版用的行业词：类别、标签、主题和公司的英文名。键是 taxonomy.ts、topics.json 里的中文写法或 key；
// 换行业时和它们一起改。网页英文页和英文的公开接口都读这里，没写到的词照原样显示；tests/industry-english.standalone.test.ts 检查都写到了。
import type { CATEGORIES } from "./taxonomy.ts";

type CategoryKey = (typeof CATEGORIES)[number]["key"];

/** 类别：筛选标签、分类 RSS 标题、日报栏目。 */
export const CATEGORY_EN: Record<CategoryKey, { label: string; feedLabel: string; section: string }> = {
  "ai-models": { label: "Models", feedLabel: "AI Models", section: "Model releases & updates" },
  "ai-products": { label: "Products", feedLabel: "AI Products", section: "Product launches & updates" },
  industry: { label: "Industry", feedLabel: "Industry News", section: "Industry news" },
  paper: { label: "Papers", feedLabel: "Papers", section: "Research papers" },
  tip: { label: "Tutorials", feedLabel: "Tutorials", section: "Tips & opinions" },
  opinion: { label: "Opinion", feedLabel: "Opinion", section: "Tips & opinions" },
};

/** 标签（含 TAG_DISPLAY 里给读者看的短词）。 */
export const TAG_EN: Record<string, string> = {
  产品更新: "Product updates", 模型发布: "Model releases", "论文/研究": "Research", 论文: "Papers", "开源/仓库": "Open source", 开源: "Open source",
  "教程/实践": "Tutorials", 教程: "Tutorials", "现象/趋势": "Trends", 趋势: "Trends", 大佬观点: "Opinion", "评测/基准": "Benchmarks", 评测: "Benchmarks",
  "安全/对齐": "Safety", 安全: "Safety", 行业动态: "Industry", "政策/监管": "Policy", 政策: "Policy", "非AI/通用工具": "General tools", 其他: "Other",
  Agent: "Agents", 编码: "Coding", 推理: "Reasoning", 多模态: "Multimodal", 语音: "Voice", 视频: "Video", 图像生成: "Image generation", RAG: "RAG",
  端侧: "On-device", "数据/训练": "Data & training", 数据与训练: "Data & training", 搜索: "Search", "部署/工程": "Engineering", 工程部署: "Engineering",
  开源生态: "Open source", 具身智能: "Embodied AI", "MCP/工具调用": "MCP & tool use", "MCP 与工具调用": "MCP & tool use",
};

/** 主题（topics.json 的 slug）：名字和一句话介绍。 */
export const TOPIC_EN: Record<string, { name: string; definition: string }> = {
  codex: { name: "Codex", definition: "OpenAI's coding models and agents across the terminal, desktop and cloud." },
  "claude-code": { name: "Claude Code", definition: "The development of Anthropic’s coding tool from a terminal assistant to cloud collaboration." },
  "glm-5-4": { name: "GLM-5.4", definition: "The GLM-5.4 release, API access, open weights and deployment." },
  openai: { name: "OpenAI / ChatGPT", definition: "The latest on GPT models, ChatGPT and Sora, plus OpenAI's strategy and people." },
  anthropic: { name: "Anthropic / Claude", definition: "Claude models, Claude Code and Anthropic's products, research and company news." },
  google: { name: "Google / Gemini", definition: "Gemini models and apps, Google DeepMind research and Google's AI products." },
  deepseek: { name: "DeepSeek", definition: "DeepSeek's model releases, papers, open weights and API changes." },
  qwen: { name: "Qwen", definition: "Qwen models from flagship to on-device releases, open weights and updates to the Qwen app." },
  kimi: { name: "Moonshot AI / Kimi", definition: "Kimi models and apps from Moonshot AI, and the company's news." },
  minimax: { name: "MiniMax", definition: "MiniMax's models for text, speech, video and images, and its products." },
  zhipu: { name: "Zhipu GLM", definition: "Zhipu AI's GLM models, Z.ai products and company news." },
  xai: { name: "xAI / Grok", definition: "Grok models and apps from xAI, and the company's news." },
  meta: { name: "Meta / Llama", definition: "Meta's AI models, Llama, Meta AI products and its superintelligence lab." },
  microsoft: { name: "Microsoft / Copilot", definition: "Copilot, Microsoft's own models and its AI platform and research." },
  nvidia: { name: "NVIDIA", definition: "NVIDIA's AI chips, systems, software and models, and company news." },
  "hugging-face": { name: "Hugging Face", definition: "Hugging Face's platform, open-source libraries, models and datasets." },
  cursor: { name: "Cursor", definition: "The Cursor AI code editor: releases, models and company news." },
  openrouter: { name: "OpenRouter", definition: "OpenRouter's model marketplace, rankings and API changes." },
  bytedance: { name: "ByteDance / Doubao", definition: "ByteDance Seed research, Doubao models and apps, TRAE coding tools and Volcengine AI news." },
  tencent: { name: "Tencent Hunyuan", definition: "Tencent's Hunyuan models, open-source 3D and multimodal releases, and Yuanbao app updates." },
  baidu: { name: "Baidu ERNIE", definition: "Baidu's ERNIE models, open releases, Baidu AI Cloud and Apollo Go autonomous driving." },
  "ant-group": { name: "Ant Group / Ling", definition: "Ant Group's Ling models, inclusionAI open research and embodied AI initiatives." },
  stepfun: { name: "StepFun", definition: "StepFun's Step multimodal, speech and reasoning models, open releases and partnerships." },
  openbmb: { name: "OpenBMB / MiniCPM", definition: "ModelBest and OpenBMB's MiniCPM on-device models, open releases and hardware collaborations." },
  xiaomi: { name: "Xiaomi MiMo", definition: "Xiaomi's MiMo models, open releases and on-device AI across phones, cars and home hardware." },
  kling: { name: "Kling AI", definition: "Kuaishou's Kling video and image generation models, creative controls and product updates." },
  meituan: { name: "Meituan LongCat", definition: "Meituan's LongCat models, open-source releases and AI in local services and delivery." },
  sensetime: { name: "SenseTime", definition: "SenseTime's SenseNova models, multimodal vision systems and AI compute infrastructure." },
  sandai: { name: "Sand.ai", definition: "Sand.ai’s MAGI video generation models, inference tools and company news." },
  shengshu: { name: "Shengshu / Vidu", definition: "Shengshu Technology's Vidu video generation models, multi-subject workflows and company news." },
  kunlun: { name: "Kunlun / Skywork", definition: "Kunlun Tech's Skywork models, open-source releases and AI music and video products." },
  xiaohongshu: { name: "Xiaohongshu REDtech", definition: "Xiaohongshu's technical releases in open models, multimodal generation and AI search." },
  jingdong: { name: "JD JoyAI", definition: "JD.com's JoyAI models, agent frameworks and enterprise AI in retail and logistics." },
  unitree: { name: "Unitree Robotics", definition: "Unitree's humanoid and quadruped robots, motion control demos, open SDKs and commercial rollouts." },
  manus: { name: "Manus", definition: "General-purpose AI agent Manus: product updates, use cases and company news." },
  mistral: { name: "Mistral AI", definition: "Mistral AI's open-weight and commercial models, Le Chat updates and enterprise partnerships." },
  cohere: { name: "Cohere", definition: "Enterprise AI lab Cohere's Command, Embed and Rerank models and research releases." },
  perplexity: { name: "Perplexity", definition: "AI search engine Perplexity: product launches, Comet browser, deep research and company news." },
  midjourney: { name: "Midjourney", definition: "Midjourney's image and video generation models, web editing tools and community updates." },
  elevenlabs: { name: "ElevenLabs", definition: "ElevenLabs voice synthesis, conversational voice agents, audio models and product news." },
  suno: { name: "Suno", definition: "AI music platform Suno: model releases, creation workflows and licensing developments." },
  cognition: { name: "Cognition / Devin", definition: "Cognition's autonomous software engineer Devin, Windsurf and coding agent updates." },
  "luma-ai": { name: "Luma AI", definition: "Luma AI's Dream Machine and Ray video models, 3D vision tools and product updates." },
  pixverse: { name: "PixVerse", definition: "PixVerse video generation models, real-time video creation and creator platform updates." },
  "figure-ai": { name: "Figure AI", definition: "Humanoid robotics company Figure AI: Helix models, factory deployments and funding news." },
  "physical-intelligence": { name: "Physical Intelligence", definition: "Physical Intelligence's generalist robot foundation models, papers and research demos." },
  "world-labs": { name: "World Labs", definition: "Spatial intelligence startup World Labs: world models, 3D generation and product releases." },
  "thinking-machines": { name: "Thinking Machines Lab", definition: "Research, team updates and product launches from Thinking Machines Lab." },
  "safe-superintelligence": { name: "Safe Superintelligence", definition: "Funding, compute partnerships and research updates from Safe Superintelligence (SSI)." },
  waymo: { name: "Waymo", definition: "Autonomous driving leader Waymo: robotaxi expansion, world models and next-gen hardware." },
  apple: { name: "Apple", definition: "Apple Intelligence, Siri upgrades, Apple Silicon on-device inference and open AI research." },
  amazon: { name: "Amazon / AWS", definition: "Amazon Nova models, AWS Bedrock, Trainium chips and Alexa+ AI updates." },
  amd: { name: "AMD", definition: "AMD Instinct AI accelerators, the ROCm open software stack and major lab compute partnerships." },
  agent: { name: "Agents", definition: "AI agents that plan and act: products, frameworks, research and real-world use." },
  coding: { name: "AI Coding", definition: "AI for writing software: coding models, coding agents, IDEs and how developers use them." },
  reasoning: { name: "Reasoning", definition: "How models reason: reasoning models, test-time compute and the research behind them." },
  multimodal: { name: "Multimodal", definition: "Models that see, hear and read together, and what they're used for." },
  "image-gen": { name: "Image Generation", definition: "Image generation and editing models and products." },
  video: { name: "AI Video", definition: "Video generation models, tools and how they're used." },
  voice: { name: "Voice & Audio", definition: "Speech recognition, voice synthesis, voice agents and music generation." },
  embodied: { name: "Embodied AI", definition: "Robots and AI in the physical world: models, hardware and research." },
  "on-device": { name: "On-device AI", definition: "Small models and AI running on phones, laptops and other devices." },
  "open-source": { name: "Open Source", definition: "Open-weight models, open-source AI projects and the community around them." },
  engineering: { name: "Engineering", definition: "Serving, deploying and building with AI models in production." },
  "data-training": { name: "Data & Training", definition: "Training data, training methods and the infrastructure behind new models." },
  safety: { name: "Safety & Alignment", definition: "AI safety, alignment, security and misuse: research and incidents." },
  mcp: { name: "MCP", definition: "The Model Context Protocol, its specifications, developer tools and integrations." },
  rag: { name: "RAG", definition: "Retrieval-augmented generation: vector databases, document parsing, knowledge bases and grounding." },
  search: { name: "AI Search", definition: "AI search products, deep research tools and web-grounded answering." },
  "model-releases": { name: "Model Releases", definition: "New models and model updates from every lab." },
  "product-updates": { name: "Product Updates", definition: "New AI products and features, and changes to existing ones." },
  papers: { name: "Research Papers", definition: "Papers, technical reports, benchmarks and datasets." },
  benchmarks: { name: "Benchmarks", definition: "New benchmarks, leaderboards and how models score on them." },
  tutorials: { name: "Tutorials", definition: "How-tos, prompts, workflows and hands-on lessons you can reuse." },
  opinions: { name: "Opinion", definition: "What leading people in AI think: essays, interviews and predictions." },
  trends: { name: "Trends", definition: "Patterns across the AI world: adoption, markets and how things are changing." },
  industry: { name: "Industry News", definition: "Funding, deals, people, partnerships, lawsuits and other company news." },
  policy: { name: "Policy & Regulation", definition: "AI laws, regulation, government policy and their effects." },
};

/** 主题分组（topics.json 的 groups）。 */
export const TOPIC_GROUP_EN: Record<string, { name: string; blurb: string }> = {
  company: { name: "Companies & Models", blurb: "Follow the key companies: model releases, product changes and moves" },
  field: { name: "Research Areas", blurb: "Go deep by area: agents, multimodal, embodied AI…" },
  genre: { name: "Content Types", blurb: "Browse by kind: new models, papers, tutorials, opinion…" },
};

/** 日报报头“N 个新模型”。 */
export const RELEASE_UNIT_EN = { one: "new model", many: "new models" };
