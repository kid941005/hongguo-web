// 推荐排序：本地受众偏好 + 跨榜单打散 + 同系列只先推一部。
//
// 上游榜单没有提供男女频字段（实测 gender 参数不生效），所以这里只做「偏好提示」：
// 从片名、简介和题材标签估算，拿不准的标为 unknown，男频/女频都会保留它。
// 结果是启发式的，不应当作官方分频或绝对准确的分类。

export const AUDIENCE_VALUES = ["all", "male", "female"];

// 只认明确的受众/题材信号；play-safe 的通用词（重生、穿越、逆袭…）不单独判性别。
const MALE_TITLE = /赘婿|憨婿|神婿|战神|神豪|龙王|兵王|武帝|仙帝|神帝|天尊|剑神|剑仙|医王|神医|医圣|医仙|首富|大佬|球王|修仙|修真|仙途|飞升|御兽|宗门|灵兽|末世|末日|废土|天灾|求生|副本|试炼|庇护所|领主|国运|机甲|科幻|星际|透视|吞噬|进化|系统|逆袭|无敌|最强|神级|满级|觉醒|游戏入侵|全民|持械|朝堂|首辅|权臣|皇子|皇太子|皇外甥|世子|龙帝|神王|武神|大帝|魔尊|剑尊/g;
const FEMALE_TITLE = /闪婚|再婚|离婚|前夫|前妻|老公|小媳妇|媳妇|娘子|王妃|皇后|千金|夫人|主母|长姐|大小姐|白月光|替身|追妻|追夫|先婚后爱|甜宠|虐恋|萌宝|崽崽|福宝|后妈|后娘|养女|继母|嫡女|庶女|贵女|女配|女主|娇妻|团宠|带娃|养娃|宝妈|怀孕|孕期|和离|退婚|改嫁|再嫁|嫁给|嫁对人|未婚夫|新郎|萌娃|福星|小师妹|弱女|医女|妖女|神女|龙女|圣女|娇女|孤女|小姐|护夫|她/g;
const MALE_DESC = /赘婿|男主|仙帝|神皇|龙帝|魔帝|神王|武帝|医圣|神医|神豪|兵王|战神|修真|修仙|宗门|灵石|境界|王朝|皇位|夺嫡|权谋|首辅|权臣|战场|皇帝|将军|军团|领主|丧尸|庇护所|异能|副本|机甲|建城|首富|神级|最强|无敌|称帝|少年|男频|老婆/g;
const FEMALE_DESC = /女主|甜宠|虐恋|替嫁|退婚|未婚夫|前夫|前妻|闪婚|再婚|和离|后妈|嫡女|庶女|王妃|皇后|太子妃|公主|千金|团圆|团宠|福宝|带娃|养娃|豪门|总裁|白月光|追妻|追夫|先婚后爱|婆家|侯府|选妃|夫人|主母|闺蜜|爱情|女频|少女|姑娘|女孩|姐姐|妹妹/g;
const MALE_TAGS = { "玄幻": 0.7, "玄幻仙侠": 1, "升级流": 1, "都市玄幻": 0.7, "异能": 0.7, "末世灾难": 0.6, "灾难": 0.4, "御兽": 0.8, "科幻": 0.7, "朝堂谋略": 0.7, "江湖武侠": 0.5, "经营奋斗": 0.5, "悬疑": 0.2 };
const FEMALE_TAGS = { "爱情": 0.8, "女性成长": 2, "古风爱情": 0.8, "年代爱情": 0.8, "奇幻爱情": 0.8, "家庭": 0.5, "成长": 0.3, "萌宝": 1.5 };
const SCORE_THRESHOLD = 2; // 分差达到 2 才算有把握，否则保留在两侧作为「待确认」

export function normalizeAudience(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  if (v === "male" || v === "男" || v === "男频") return "male";
  if (v === "female" || v === "女" || v === "女频") return "female";
  return "all";
}

export function audienceLabel(value) {
  const aud = normalizeAudience(value);
  return aud === "male" ? "男频" : aud === "female" ? "女频" : "全部";
}

function matchCount(text, pattern) {
  return (String(text || "").match(pattern) || []).length;
}

function tagTokens(tags) {
  const raw = Array.isArray(tags) ? tags.join("/") : String(tags || "");
  return raw.split(/[\/·]/).map((part) => part.trim()).filter(Boolean);
}

/**
 * 估算一部剧的受众偏好。返回 { audience: "male" | "female" | "unknown", score: 分差绝对值 }。
 * 标题和标签是强信号；简介关键词与「她/他」出现次数是弱信号，避免长简介淹没标题。
 * 未知（分差不足 2）时 audience 为 unknown，调用方不应当成确定性分类。
 */
export function audienceProfile(item) {
  const row = item || {};
  const title = String(row.title || "");
  const desc = String(row.description || row.desc || "");
  let male = matchCount(title, MALE_TITLE) * 2;
  let female = matchCount(title, FEMALE_TITLE) * 2;
  male += Math.min(4, matchCount(desc, MALE_DESC));
  female += Math.min(4, matchCount(desc, FEMALE_DESC));
  // 简介常以主角代词开头；「其他」里的“他”不是男性代词。上限只作微弱破平。
  const she = matchCount(desc, /她/g);
  const he = Math.max(0, matchCount(desc, /他/g) - matchCount(desc, /其他/g));
  female += Math.min(3, she * 0.5);
  male += Math.min(2, he * 0.3);
  for (const tag of tagTokens(row.tags)) {
    if (MALE_TAGS[tag]) male += MALE_TAGS[tag];
    if (FEMALE_TAGS[tag]) female += FEMALE_TAGS[tag];
  }
  const diff = Math.round((male - female) * 10) / 10;
  return {
    audience: diff >= SCORE_THRESHOLD ? "male" : diff <= -SCORE_THRESHOLD ? "female" : "unknown",
    score: Math.abs(diff),
  };
}

export function audienceOf(item) {
  return audienceProfile(item).audience;
}

// 同一系列的第 N 季归成一家：去标点 → 剥掉尾部「第N季 / N季 / N」直到不再变化。
// 例：持械入宋：第十季 / 持械入宋第十一季 / 持械入宋 第三季 → 持械入宋；蜜梨传3 → 蜜梨传。
export function familyKey(item) {
  const title = String((item && item.title) || "");
  let key = title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  let previous;
  do {
    previous = key;
    key = key.replace(/(?:第)?[0-9零一二三四五六七八九十百千两]+(?:季|部)$/, "").replace(/[0-9]+$/, "");
  } while (key && key !== previous);
  return key || title.toLowerCase() || "(无标题)";
}

function boardKey(item) {
  return String((item && (item.bang || item.sourceName)) || "其他榜单");
}

// 按桶（榜单）轮流取，先保证每个榜单都能露脸。family 已在 seen 的直接跳过。
function appendUniqueFamilies(list, seen, out) {
  const buckets = new Map();
  for (const item of list) {
    const key = boardKey(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const arr of buckets.values()) {
      while (arr.length && seen.has(familyKey(arr[0]))) arr.shift();
      if (arr.length) {
        const item = arr.shift();
        seen.add(familyKey(item));
        out.push(item);
        progressed = true;
      }
    }
  }
}

function appendRoundRobin(list, out) {
  const buckets = new Map();
  for (const item of list) {
    const key = boardKey(item);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const arr of buckets.values()) {
      if (arr.length) { out.push(arr.shift()); progressed = true; }
    }
  }
}

/**
 * 对整池重排（不丢条目、不改对象）：
 * - all：四榜轮转；同一系列先推一部，其它季放到本轮末尾。
 * - male/female：先筛掉确定属于另一侧的剧；有把握的同侧剧优先，待确认保留；第一轮每系列先一部，剩余条目最后按榜单轮转补齐。
 * - 有把握与待确认两档内部仍按原顺序（原池按评分降序）；跨榜轮转只改变榜单间的相对位置；不把同一榜内的低分剧排到高分剧前。
 */
export function arrangeRecommend(pool, audience = "all") {
  const source = Array.isArray(pool) ? pool.filter(Boolean) : [];
  const aud = normalizeAudience(audience);
  if (aud !== "all") {
    const eligible = source.filter((item) => {
      const kind = audienceOf(item);
      return kind === "unknown" || kind === aud;
    });
    const matched = eligible.filter((item) => audienceOf(item) === aud);
    const neutral = eligible.filter((item) => audienceOf(item) === "unknown");
    const out = [];
    const seen = new Set();
    appendUniqueFamilies(matched, seen, out);
    appendUniqueFamilies(neutral, seen, out);
    const picked = new Set(out);
    appendRoundRobin(eligible.filter((item) => !picked.has(item)), out);
    return out;
  }
  const out = [];
  const seen = new Set();
  appendUniqueFamilies(source, seen, out);
  const picked = new Set(out);
  appendRoundRobin(source.filter((item) => !picked.has(item)), out);
  return out;
}
