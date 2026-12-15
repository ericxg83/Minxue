import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeAnswer, isDecisiveSolutionSetMismatch, normalizeChoiceAnswer, normalizeQuestionType, stripAnswerScaffolding, sanitizeReferenceAnswer, detectUnverifiableReference, describeUnverifiableReference } from '../server/services/judgeService.js'

test('normalizes explicit choice answer variants globally', () => {
  assert.equal(normalizeChoiceAnswer('D'), 'D')
  assert.equal(normalizeChoiceAnswer('(D)'), 'D')
  assert.equal(normalizeChoiceAnswer(String.fromCharCode(0xFF08, 0x9009, 0x20, 0x44, 0xFF09)), 'D')
  assert.equal(normalizeChoiceAnswer(String.fromCharCode(0x7B54, 0x6848, 0x4E3A) + ':d.'), 'D')
  assert.equal(normalizeQuestionType(String.fromCharCode(0x9009, 0x62E9, 0x9898)), 'choice')
  assert.equal(normalizeQuestionType(String.fromCharCode(0x5355, 0x9009, 0x9898)), 'choice')
  assert.equal(normalizeChoiceAnswer('2D'), '')
  assert.equal(normalizeChoiceAnswer('xD'), '')
})

test('does not misjudge a correct option when question type is wrong', () => {
  assert.deepEqual(judgeAnswer('D', 'D', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('(D)', 'D', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer(String.fromCharCode(0x9009) + 'D', 'D', 'unknown'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('B', 'D', 'fill'), { isCorrect: false, unrecognized: false })
})

test('keeps existing mathematical equivalence behavior', () => {
  assert.deepEqual(judgeAnswer('1/2', '0.5', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer(String.fromCharCode(0x221A) + '4', '2', 'answer'), { isCorrect: true, unrecognized: false })
})

// 学生答案与标准答案逐字符相同却判错的回归：
// narrowToFinalAnswer 只收窄学生侧（取最后一个 "=" 右侧），参考答案不收窄，
// "x = -m ± √n" 被比成 "-m±√n" vs "x=-m±√n"；± 无法数值化，下游兜底也救不回来。
test('identical student and reference answers are always correct', () => {
  const pm = '±'      // ±
  const sqrt = '√'    // √
  const ang = '∠'     // ∠
  const same = `x = -m ${pm} ${sqrt}n`
  assert.deepEqual(judgeAnswer(same, same, 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer(`x=-m${pm}${sqrt}n`, same, 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer(`${ang}A=${ang}D`, `${ang}A=${ang}D`, 'fill'), { isCorrect: true, unrecognized: false })
  // 仍要能判错：变量前缀相同、答案本体不同
  assert.deepEqual(judgeAnswer(`x = -m ${pm} ${sqrt}k`, same, 'fill'), { isCorrect: false, unrecognized: false })
  // 归一化后都成空串（学生只写了标点）不能算命中
  const ju = String.fromCharCode(0x3002)  // 。
  const dou = String.fromCharCode(0xFF0C) // ，
  assert.deepEqual(judgeAnswer(ju, dou, 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer(ju, ju, 'fill'), { isCorrect: false, unrecognized: false })
})

const SQRT = '√'
const CN_AND = '和'                    // 和
const CN_COMMA = '，'                  // ，
const BLANK1 = '第一空为'  // 第一空为
const BLANK2 = '第二空为'  // 第二空为

// 二次根式化简题：系数在根号外还是写成分数、两空用"和"还是逗号连接，都是同一个答案
test('multi-blank radical answers survive separator and wording differences', () => {
  assert.deepEqual(
    judgeAnswer(`5${SQRT}3, (5/2)${SQRT}6`, `5${SQRT}3 ${CN_AND} (5${SQRT}6)/2`, 'fill'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer(
      `(7/4)${SQRT}(2m), (13/7)${SQRT}(7(a-b))`,
      `${BLANK1} (7${SQRT}(2m))/4${CN_COMMA}${BLANK2} (13${SQRT}(7(a-b)))/7`, 'fill'),
    { isCorrect: true, unrecognized: false })
  // 嵌套括号的根号必须真的参与求值，不能因为解析失败就判错
  assert.deepEqual(
    judgeAnswer(`(13/7)${SQRT}(7(a-b))`, `(13${SQRT}(7(a-b)))/7`, 'fill'),
    { isCorrect: true, unrecognized: false })
  // 其中一空答错，整题仍判错
  assert.deepEqual(
    judgeAnswer(`5${SQRT}3, (5/2)${SQRT}6`, `5${SQRT}3 ${CN_AND} (7${SQRT}6)/2`, 'fill'),
    { isCorrect: false, unrecognized: false })
})

// 比例答案：同一个比的不同写法算对，但比里各项的顺序不能乱
test('ratio answers compare by value, not by digit set', () => {
  assert.deepEqual(judgeAnswer(`${SQRT}6:2`, `${SQRT}3:${SQRT}2`, 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('3:2', '6:4', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2:3', '3:2', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer(`${SQRT}6:2`, `${SQRT}3:2`, 'fill'), { isCorrect: false, unrecognized: false })
})

// 2026-10-23 用户截图 #7（位似面积比）：参考「1:4」、学生「1/4」——同一结论两种写法
// （a:b 的比值就是 a/b），旧实现三条通道全挂 ⇒ 正确答案被判错并进错题本。
// 只认「左右项与分子分母逐项相等」，顺序反 / 连比一律不认。
test('ratio vs fraction: a:b equals a/b, but never reversed', () => {
  assert.deepEqual(judgeAnswer('1/4', '1:4', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('1:4', '1/4', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('1 / 4', '1:4', 'fill'), { isCorrect: true, unrecognized: false })
  // 顺序颠倒不是同一件事
  assert.deepEqual(judgeAnswer('3/2', '2:3', 'fill'), { isCorrect: false, unrecognized: false })
  // 三项连比不适用本规则
  assert.deepEqual(judgeAnswer('1/4', '1:4:9', 'fill'), { isCorrect: false, unrecognized: false })
})

// 答案脚手架剥离：只吃行首闭集词，绝不误伤句中同形词或纯叙述答案
test('stripAnswerScaffolding removes only leading narrative shells', () => {
  const CN = (s) => s
  // 行首闭集词 + 冒号/为/是
  assert.equal(stripAnswerScaffolding(CN('答案为 512/125')), '512/125')
  assert.equal(stripAnswerScaffolding(CN('答：512/125')), '512/125')
  assert.equal(stripAnswerScaffolding(CN('解：x = 3')), 'x = 3')
  assert.equal(stripAnswerScaffolding(CN('正确答案是 D')), 'D')
  assert.equal(stripAnswerScaffolding(CN('结果为') + `3${SQRT}2`), `3${SQRT}2`)
  // 裸引导词 + 数学字符
  assert.equal(stripAnswerScaffolding(CN('为 512/125')), '512/125')
  assert.equal(stripAnswerScaffolding(CN('即 ') + `${SQRT}6/2`), `${SQRT}6/2`)
  // 句中同形词绝不动："底角的余弦值等于 3/4 或 1/3" 整体是真答案
  assert.equal(stripAnswerScaffolding(CN('底角的余弦值等于 3/4 或 1/3')), CN('底角的余弦值等于 3/4 或 1/3'))
  // 纯叙述答案（剥完不含数学内容）原样返回，不被削成半句
  assert.equal(stripAnswerScaffolding(CN('答案是对的')), CN('答案是对的'))
  assert.equal(stripAnswerScaffolding(CN('为难')), CN('为难'))
  // 无前缀答案不动
  assert.equal(stripAnswerScaffolding(`3${SQRT}2`), `3${SQRT}2`)
  assert.equal(stripAnswerScaffolding('D'), 'D')
  assert.equal(stripAnswerScaffolding(''), '')
})

// 2026-09-02 用户截图：填空题"用 > < = 填空"两个空
// 参考答案 AI 解析成 "(1) =; (2) <"，学生写 "=, <"。
// 序号壳不剥掉 → 逐项比对变成 "=" vs "(1) =" 永不等，符号无数字给兜底，整题判错。
test('multi-blank compare-symbol answers strip sequence labels', () => {
  // 主路径：参考答案带 (N) 序号壳 + 学生裸符号
  assert.deepEqual(
    judgeAnswer('=, <', '(1) =; (2) <', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 学生用空格分隔也能命中（splitBySpace 路径）
  assert.deepEqual(
    judgeAnswer('= <', '(1) =; (2) <', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 全角括号也支持
  assert.deepEqual(
    judgeAnswer('=, <', '（1）=;（2）<', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 一空答错仍要判错（不要宽松兜底）
  assert.deepEqual(
    judgeAnswer('=, >', '(1) =; (2) <', 'fill'),
    { isCorrect: false, unrecognized: false })
  // 单空填错也判错
  assert.deepEqual(
    judgeAnswer('=, =', '(1) =; (2) <', 'fill'),
    { isCorrect: false, unrecognized: false })
})

// 2026-09-02 用户截图：解答题"列点作答"型
// 学生答案 "当x=0时, y=3; 当x=-1时, y=0"，参考 "3, 0"。
// 之前 splitAnswers 按 ,; 切成 4 段、参考 2 段、段数不等跳过；
// extractAndCompare 把 x=0/y=3/x=-1/y=0 全数字抽出得 [-1,0,0,3] vs [0,3]，
// -1 多出来 + 集合不对等 → 整题判错。
test('solve-by-points answer matches reference value list', () => {
  // 主路径：键值叙述 vs 裸数字列表
  assert.deepEqual(
    judgeAnswer('当x=0时, y=3; 当x=-1时, y=0', '3, 0', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 紧凑写法（无"当""时"，逗号分隔）
  assert.deepEqual(
    judgeAnswer('x=0, y=3; x=-1, y=0', '3, 0', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 两边都是键值叙述，按顺序比对
  assert.deepEqual(
    judgeAnswer('当x=0时, y=3; 当x=-1时, y=0', '当x=0时, y=3; 当x=-1时, y=0', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 一组答错仍判错（不要宽松兜底）
  assert.deepEqual(
    judgeAnswer('当x=0时, y=4; 当x=-1时, y=0', '3, 0', 'answer'),
    { isCorrect: false, unrecognized: false })
})

// 2026-09-11 用户截图：两道最小公倍数解答题被误判为错。
// 共同根因：判题不认识"答:……是N"最终结论句式——
//   · 题#11 OCR 把题干数字"4、8和16"混进答案字段，数字集合兜底因学生
//     多出 4、8 而比对失败（参考 "16"，学生结论"最小公倍数是16"）；
//   · 短除法两小问含大量过程数字，收窄只取最后一个"="/"答:"后内容，
//     只能捞出 126，与参考 "90,126" 2 段对不上。
test('answer-statement (答:) final results match reference', () => {
  // 案例1：题干数字混入 + "答:最小公倍数是16"
  assert.deepEqual(
    judgeAnswer('解: 答: 最小公倍数是16\n4、8和16', '16', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 案例2：短除法两小问，过程数字 + 两个"答:"句
  const shortDivision = '解: 2|18 30\n 3|9 15\n 3 5\n 2×3×3×5=90\n答:最小公倍数是90' +
    '\n解: 3|42 63\n 7|14 21\n 2 3\n 3×7×2×3=126\n答:42和63最小公倍数是126'
  assert.deepEqual(
    judgeAnswer(shortDivision, '90,126', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 真答错必须仍判错：结论值与参考不等
  assert.deepEqual(
    judgeAnswer('解: 答: 最小公倍数是48\n4、8和16', '16', 'answer'),
    { isCorrect: false, unrecognized: false })
  const wrongSecond = shortDivision.replace('是126', '是128')
  assert.deepEqual(
    judgeAnswer(wrongSecond, '90,126', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 只答一小问（结果序列段数不足）不判对
  assert.deepEqual(
    judgeAnswer('解: 2|18 30\n答:最小公倍数是90', '90,126', 'answer'),
    { isCorrect: false, unrecognized: false })
})

// 2026-10-23 用户截图：解答题 #17（+4.2-(-15.6)=19.8m / +4.2-(-30.5)=34.7m）。
// 「答：点A比点B高19.8m，点A比点C高34.7m」这类**叙述式答句**不含「是/为/等于/=」，
// 旧 extractAnswerStatementResults 直接返回 [] ⇒ 答句通道失效，落到 extractAndCompare；
// 而过程数字（4.2 / 15.6 / 30.5）撑大学生数字集合 ⇒ 正确答案被判错（假红叉进错题本）。
// 修法：答句无「是/为」时，按分句取唯一数字（每分句恰好一个数字，否则整体放弃）。
test('narrative 答: clause (no 是/为/=) still extracts final results', () => {
  const stu = '+4.2 - (-15.6) = 19.8m\n+4.2 - (-30.5) = 34.7m\n答：点A比点B高19.8m，点A比点C高34.7m'
  assert.deepEqual(judgeAnswer(stu, '19.8，34.7', 'answer'), { isCorrect: true, unrecognized: false })

  // 不得放水①：第二问真答错（30.5 ≠ 34.7）仍判错
  assert.deepEqual(
    judgeAnswer('+4.2 - (-15.6) = 19.8m\n+4.2 - (-30.5) = 30.5m\n答：点A比点B高19.8m，点A比点C高30.5m',
      '19.8，34.7', 'answer'),
    { isCorrect: false, unrecognized: false })

  // 不得放水②：只答一问（段数不足）不判对
  assert.deepEqual(
    judgeAnswer('+4.2 - (-15.6) = 19.8m\n答：点A比点B高19.8m', '19.8，34.7', 'answer'),
    { isCorrect: false, unrecognized: false })

  // 不得放水③：分句里出现多个数字（过程/题干混入）→ 整体放弃，不猜
  assert.deepEqual(
    judgeAnswer('答：A比B高19.8m，C比D高34.7m 和 12m', '19.8，34.7', 'answer'),
    { isCorrect: false, unrecognized: false })
})

// 2026-10-23 用户截图 #7（抛物线 y=ax² 过 A(-1,4)、B(m,4)，只问第(2)问）：
// 学生「过程多行 + 结论行 B(1,4) / 是」，参考「B(1,4)，是」—— 同一结论，只差一个逗号和换行。
// normalizeAnswer 刻意保留逗号（多答案语义），字面比较失败 ⇒ 落到数字集合兜底，
// 过程数字把集合撑大 ⇒ 正确答案被判错。修法：去分隔符后逐字相同且含非数字字符即等价。
test('punctuation-only difference on conclusion line still matches', () => {
  const ref = 'B(1,4)，是'
  const stu = '将B(m,4)代入\n4=4m^2\n1=m^2\nm=1\nB(1,4)\n是'
  assert.deepEqual(judgeAnswer(stu, ref, 'answer'), { isCorrect: true, unrecognized: false })
  // 不得放水①：结论说「不是」仍判错
  assert.deepEqual(
    judgeAnswer('将B(m,4)代入\n4=4m^2\n1=m^2\nm=1\nB(1,4)\n不是', ref, 'answer'),
    { isCorrect: false, unrecognized: false })
  // 不得放水②：坐标算错仍判错
  assert.deepEqual(
    judgeAnswer('将B(m,4)代入\n4=4m^2\n1=m^2\nm=1\nB(-1,4)\n是', ref, 'answer'),
    { isCorrect: false, unrecognized: false })
  // 不得放水③：纯数字多空答案不能因去分隔符而粘连（"3,5" ≠ "35"）
  assert.deepEqual(judgeAnswer('3,5', '35', 'fill'), { isCorrect: false, unrecognized: false })
})

// 2026-10-23 用户截图 #23（二次函数 △PAB 直角三角形，两解）：
// 参考给一般式「y = 1/2x² - x - 3/2 或 y = -1/2x² + x + 3/2」，
// 学生给顶点式「y=1/2(x-1)²-2 / y=-1/2(x-1)²+2」，两解连写一行。
// 单表达式 isMathEquivalent 已能判顶点式↔一般式等价，但整串比较读不懂「或」与第二个 y=，
// narrowToFinalAnswer 又只留最后一个解 ⇒ 两个解都对却判错。修法：逐个扫 y= 表达式一一配对。
test('multiple function expressions pair up across vertex/general form', () => {
  const ref = 'y = 1/2 x² - x - 3/2 或 y = -1/2 x² + x + 3/2'
  const stu = 'a-b+c=0 9a-3b+c=0 a+b+c=2 解得 a=1/2 b=-1 c=-3/2 ... y=1/2(x-1)²-2 y=-1/2(x-1)²+2'
  assert.deepEqual(judgeAnswer(stu, ref, 'answer'), { isCorrect: true, unrecognized: false })
  // 两解顺序颠倒同样算对（解集无序）
  assert.deepEqual(
    judgeAnswer('y=-1/2(x-1)²+2 y=1/2(x-1)²-2', ref, 'answer'),
    { isCorrect: true, unrecognized: false })
  // 不得放水①：只写一个解（数量不等）仍判错
  assert.deepEqual(
    judgeAnswer('解得 a=1/2 b=-1 c=-3/2 y=1/2(x-1)²-2', ref, 'answer'),
    { isCorrect: false, unrecognized: false })
  // 不得放水②：第二个解常数项写错仍判错
  assert.deepEqual(
    judgeAnswer('y=1/2(x-1)²-2 y=-1/2(x-1)²+3', ref, 'answer'),
    { isCorrect: false, unrecognized: false })
})

// ─────────────────────────────────────────────────────────────
// 判等层加固（2026-09-12）：用人工复核结论做基准回测定位出的 4 类纯匹配缺陷。
// 基准：近 30 天 180 道人工复核题，假错 96 → 74，假对不增，一致率 24% → 36%。
// 每组都同时锁「应判对」与「不得放水」两侧。
// ─────────────────────────────────────────────────────────────

// 缺陷 1：normalizeAnswer 的尾部标点剥离会把 '>' '<' '=' 吃成空串。
// "用 > < = 填空"是常见题型，学生与标准逐字相同却判不出（实测 7 例）。
test('pure comparison-symbol answers survive punctuation strip', () => {
  assert.deepEqual(judgeAnswer('>', '>', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('>', '＞', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('=', '“=”', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('<', '<', 'fill'), { isCorrect: true, unrecognized: false })
  // 不得放水：符号不同仍判错
  assert.deepEqual(judgeAnswer('>', '<', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('=', '>', 'fill'), { isCorrect: false, unrecognized: false })
  // 纯标点不是答案（归一化后两侧都空，不得判对）
  assert.deepEqual(judgeAnswer('。', '。', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer(',', ',', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 2：isMathEquivalent 内部不认识 \frac / \sqrt，表达式含 '\' 让 new Function
// 抛 SyntaxError → 整个数学等价分支恒为 false（实测 9 例）。
test('math equivalence understands LaTeX fractions and roots', () => {
  assert.deepEqual(
    judgeAnswer('y = -\\frac{1}{3}(x + 3)^2', 'y = -1/3(x + 3)²', 'fill'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('y = -\\frac{1}{3}x^2 + 3', 'y = -1/3x² + 3', 'fill'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('\\sqrt{2}', '√2', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 不得放水
  assert.deepEqual(
    judgeAnswer('y = -\\frac{1}{3}(x + 3)^2', 'y = -1/3(x - 3)²', 'fill'),
    { isCorrect: false, unrecognized: false })
  // 带整数前缀的 \frac 是真混合数（2又1/3 = 7/3），不得被算成 2×(1/3)
  assert.deepEqual(judgeAnswer('2\\frac{1}{3}', '7/3', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2\\frac{1}{3}', '2/3', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 2b（2026-09-22）：两处带分数归一化缺口，实测各产生 1 条错判（全库 1913 条
// 「answer + student_answer 都非空」的题里，修复前后判定只翻转这 2 条，其余 1911 条不变）。
//   ① 中文带分数 `N又a/b` 不被 extractNumericValues 当整体 → 参考「2又1/2小时」被拆成
//      0.5 与 2 两个值，再叠上「集合语义兜底允许参考答案多 1 个值」，学生只写 1/2 也判对（放水）；
//   ② 尾标点剥离先吃掉 `\frac{3}{2}` 收尾的 `}`，分数再也不转换 → `\FRAC{3}{2` 被
//      parseValueWithUnit 读成 32，学生写对 \frac{3}{2} 反而判错（假红叉）。
test('Chinese mixed numbers and trailing LaTeX fractions are normalized', () => {
  // ① 中文带分数：整体是一个数，学生只命中其中一部分不得判对
  assert.deepEqual(judgeAnswer('1/2', '2又1/2小时', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{1}{2}', '2又1/2小时', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('3/7', '4又3/7', 'fill'), { isCorrect: false, unrecognized: false })
  // 真等价写法仍判对
  assert.deepEqual(judgeAnswer('5/2', '2又1/2小时', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2.5小时', '2又1/2小时', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('4 3/7', '4又3/7', 'fill'), { isCorrect: true, unrecognized: false })

  // ② 整串就是 LaTeX 分数（尾标点剥离曾吃掉收尾 `}`）
  assert.deepEqual(judgeAnswer('\\frac{3}{2}', '1又1/2', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{3}{2}', '3/2', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\(\\frac{3}{2}\\)', '1又1/2', 'answer'), { isCorrect: true, unrecognized: false })
  // 链式等式的末段也是裸 \frac 结尾（e376e028 #9.5 实测：4/3 × 9/8 = 3/2 = 1又1/2，真值应判对）
  assert.deepEqual(
    judgeAnswer('解: 原式 = \\frac{4}{3} \\times \\frac{9}{8} = 1 \\times \\frac{3}{2} = \\frac{3}{2}', '1又1/2', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 不得放水
  assert.deepEqual(judgeAnswer('\\frac{1}{2}', '\\frac{3}{2}', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{3}{2}', '1/4', 'answer'), { isCorrect: false, unrecognized: false })
  // 反向（答案侧是 LaTeX、学生写带分数）同样成立
  assert.deepEqual(judgeAnswer('1又1/2', '\\frac{3}{2}', 'fill'), { isCorrect: true, unrecognized: false })
})

// 缺陷 3：U+2212 排版减号未归一 → 归一化后两侧仍带不同字符，
// isMathEquivalent 又因非法运算符抛错（实测 5 例）。
test('U+2212 minus sign and dash variants are normalized', () => {
  assert.deepEqual(judgeAnswer('−1/2', '-1/2', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('x=−3', 'x=-3', 'fill'), { isCorrect: true, unrecognized: false })
  // 不得放水（用不含数字的表达式，避开下面记录的既有"数字集合吞符号"通道）
  assert.deepEqual(judgeAnswer('−a + b', 'a + b', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('-2−√6或2+√6', '2', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 4：列举型答案只差分隔符（"1.2.3.4.6.12" vs "1、2、3、4、6、12"、
// "①④⑤" vs "应为①、④、⑤"）。只在两侧 ≥3 段且每段都是纯整数/带圈数字时生效。
test('enumerated answers differing only in separators', () => {
  assert.deepEqual(judgeAnswer('1.2.3.4.6.12', '1、2、3、4、6、12', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('9.18.27.36', '9, 18, 27, 36', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('①④⑤', '①,④,⑤', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('①, ④, ⑤', '应为①、④、⑤', 'fill'), { isCorrect: true, unrecognized: false })
  // 不得放水：元素不同 / 段数不同 / 只有两段（"3.5" 与 "3,5" 语义不同）
  assert.deepEqual(judgeAnswer('1.2.3.4.6.12', '1、2、3、4、6、18', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('①④⑤', '①④⑥', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('3.5', '3,5', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('16', '1、2、3、4、6、12', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 5（2026-09-22）：**符号吞没放水通道** —— judgeAnswer 曾把"只差一个负号"的答案一律判对。
// 修复前实测 9/9 全部放水：('-2','2')、('2','-2')、('3','-3')、('-1/2','1/2')、('-0.5','0.5')、
// ('-3/4','3/4')、('x=-2','x=2')、('-√5','√5')、('-2√3','2√3')。
// 根因两处，但**都不能单独改**（只修 parseValueWithUnit 修不掉——命中通道在 extractNumericValues
// 的数字集合兜底；改 extractNumericValues 又会让"学生写全了但判分器读不懂语义"的长解答
// 从判对变判错，实测 43 条翻转里约 6 条是这类误杀）。因此只加一个**纯结构**早退分支：
//   归一化后不等 + 删掉所有正负号字符后两侧相同 + 负号数量不同 + 剥符号后含非零数字。
// 全库影响面：1912 条只翻转 10 条（全部是"库内判对→实际学生答错"），人工真值集假错/假对零变化。
test('sign-only mismatches are judged wrong (sign swallowing closed)', () => {
  const SIGN_FLIPPED = [
    ['-2', '2'], ['2', '-2'], ['3', '-3'],
    ['-1/2', '1/2'], ['-0.5', '0.5'], ['-3/4', '3/4'],
    ['x=-2', 'x=2'], ['-√5', '√5'], ['-2√3', '2√3'],
  ]
  for (const [s, a] of SIGN_FLIPPED) {
    assert.deepEqual(judgeAnswer(s, a, 'fill'), { isCorrect: false, unrecognized: false },
      `符号相反不得判对：${s} vs ${a}`)
  }
  // 闸门必须收窄：以下都是**等价**写法，不得被误杀
  assert.deepEqual(judgeAnswer('+5', '5', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('-0', '0', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('-m+5', '5-m', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('-(2)', '-2', 'fill'), { isCorrect: true, unrecognized: false })
  // 长解答参考（含汉字/多等号）不得被误杀：学生 y=-(x+1)² 展开就是参考的 -x²-2x-1
  // （100c18eb #8.2 实测；它正是"改 extractNumericValues"方案会误杀的典型）
  assert.deepEqual(
    judgeAnswer('y=-(x+1)²',
      '由(1)知，抛物线的顶点坐标为(-1,-a-1)，∵抛物线的顶点在x轴上，∴-a-1=0，解得a=-1，∴抛物线的表达式为y=-x²-2x-1。',
      'answer'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('y=-(x+1)²', 'y=-x²-2x-1', 'answer'),
    { isCorrect: true, unrecognized: false })
})

// 缺陷 6（2026-10-15）：**多空逐段比对的符号放水** —— 整串符号闸（缺陷 5 修复）在
// 多空场景失灵：两侧分隔符不同（学生"；" vs 参考"，"）→ noSign(整串) 不相等 → 不触发，
// 落进 extractAndCompare 逐段数值比对，而 extractNumericValues 不认符号，
// "3/5" 与 "-3/5" 提出的数值集合同为 [0.6] → 整题判对。
// 真实案例 10491c62：「-1 2/3的相反数是__，倒数是__」学生 "1 2/3；3/5"（第二空漏负号）、
// 参考 "1 2/3，-3/5" → 判对 → 该进错题本的题没进。
// 修法：段级 signOnlyMismatch 闸（判据与整串闸逐字同构），三个逐段循环共用。
test('per-segment sign-only mismatch in multi-blank answers is judged wrong', () => {
  // 事故原题：第二空漏负号，必须判错
  assert.deepEqual(
    judgeAnswer('1 2/3；3/5', '1 2/3，-3/5', 'fill'),
    { isCorrect: false, unrecognized: false })
  // 其他分隔符组合同族：空格、分号、全角逗号
  assert.deepEqual(
    judgeAnswer('1 2/3 3/5', '1 2/3 -3/5', 'fill'),
    { isCorrect: false, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('5/3;-3/5', '5/3,3/5', 'fill'),
    { isCorrect: false, unrecognized: false })
  // 两个空都只差符号，同样判错
  assert.deepEqual(
    judgeAnswer('-2/3,3/2', '2/3,-3/2', 'fill'),
    { isCorrect: false, unrecognized: false })

  // 不得误杀：真值相等的两空答案（写法差异、分隔符差异）仍判对
  assert.deepEqual(
    judgeAnswer('1 2/3；-3/5', '5/3，-3/5', 'fill'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('-2/3, 3/2', '-2/3，3/2', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 段内等价移位（noSign 不等）不受闸影响
  assert.deepEqual(
    judgeAnswer('5-m, 3', '-m+5, 3', 'fill'),
    { isCorrect: true, unrecognized: false })
})

// 判等器形态增强（2026-10-15，全库漂移清查沉淀的三个能力缺口）：
// ① normalizeAnswer 剥 $/\(...\)/\[...\] 定界符；② 判断题 √/× 与 正确/错误 形态映射；
// ③ 纯汉字列举分隔符归一（甲乙 vs 甲、乙）。
test('latex delimiters, judge-word forms, han-only separators are normalized', () => {
  // ① $ 定界符：同值答案不得因 $ 判错
  assert.deepEqual(
    judgeAnswer('$\\sqrt{x}-\\sqrt{y}$', '\\sqrt{x}-\\sqrt{y}', 'fill'),
    { isCorrect: true, unrecognized: false })
  // ② 判断题形态：√ vs 正确
  assert.deepEqual(
    judgeAnswer('√', '“正确”', 'fill'),
    { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('×', '错误', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 含 × 的算式不得被子串映射误伤（映射只作用于整串单字符形态）
  assert.deepEqual(
    judgeAnswer('3×4=12', '12', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 注：'2×3' vs '2+3' 经既有 extractAndCompare 数字集合通道判对（数字集合不含运算符
  // 语义），属判等器既有待改进项（清单第 7 条），不在本用例范围。
  // ③ 纯汉字列举分隔符
  assert.deepEqual(
    judgeAnswer('甲乙', '甲、乙', 'fill'),
    { isCorrect: true, unrecognized: false })
  // 有数字的串不适用（防 "3.5"="35" 型粘连）：『3人，5人』vs『35人』必须仍判错
  assert.deepEqual(
    judgeAnswer('3人，5人', '35人', 'fill'),
    { isCorrect: false, unrecognized: false })
  // 真值不同的汉字串不得放水
  assert.deepEqual(
    judgeAnswer('甲丙', '甲、乙', 'fill'),
    { isCorrect: false, unrecognized: false })
})

// 多小问分段比对通道（2026-10-15）：学生 (1)/(2)/… 编号换行作答、参考一行顿号串。
test('multi-part numbered answers are compared segment by segment', () => {
  // c82389d5 实测形态：学生编号换行 vs 参考「依次为」+顿号串
  assert.deepEqual(
    judgeAnswer('(1) 17\n(2) 2/3\n(3) 5/2\n(4) 4\n(5) 0.021', '依次为 17，2/3，5/2，4，0.021', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 值不同必须判错
  assert.deepEqual(
    judgeAnswer('(1) 17\n(2) 2/3\n(3) 5/2\n(4) 4\n(5) 0.021', '依次为 17，2/3，5/2，4，0.022', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 含变量的括号 (x+1) 不得被当组号误切
  assert.deepEqual(
    judgeAnswer('(x+1)(x+5)\nx₁=-1, x₂=-5', '-1, -5', 'fill'),
    { isCorrect: true, unrecognized: false })
})

// 答案层：答案库把「答案 + 解析」粘成一串（'-1/4 解析：设直线 AB…'），
// 整串逐串比对必然判错。sanitizeReferenceAnswer 在第一个解析标记处截断，
// 四道闸门保证不把正常长答案切坏、也不让纯叙述残句变成"答案"。
// 实测覆盖面：998 题里 11 条会被截断，收益上限 2 条，与老师结论 0 冲突（安全但收益小）。
test('sanitizeReferenceAnswer truncates at first explanation marker', () => {
  assert.equal(
    sanitizeReferenceAnswer('-1/4 解析：设直线 AB 与 y 轴交于点 D，如图，则 D(0,-3)。∵'),
    '-1/4')
  assert.equal(
    sanitizeReferenceAnswer('-1 或 -6 解析：∵二次函数 y=-(x+h)² 的图像开口向下'),
    '-1 或 -6')
  assert.equal(
    sanitizeReferenceAnswer('B 解析：∵抛物线 y₁=-(x-a)² 经过点 A(c,m)，∴m=-(c-a)²'),
    'B')
  // 无解析标记 → 原样返回
  assert.equal(sanitizeReferenceAnswer('y = -1/3(x + 3)²'), 'y = -1/3(x + 3)²')
  assert.equal(sanitizeReferenceAnswer(''), '')
  // 标记在开头 → 不截（片段为空）
  assert.equal(sanitizeReferenceAnswer('解析：见课本第 12 页'), '解析：见课本第 12 页')
  // 片段超过 20 字符 → 不截，避免把正常长答案切坏
  const longHead = '这是一个长度明显超过二十个字符的答案片段内容描述文字 解析：说明如下'
  assert.equal(sanitizeReferenceAnswer(longHead), longHead)
  // 纯叙述残句不含数学字符 → 不成其为答案
  assert.equal(
    sanitizeReferenceAnswer('不对，因为274不能被4整除，而每个小组折的纸鹤数量相同'),
    '不对，因为274不能被4整除，而每个小组折的纸鹤数量相同')
})

test('reference truncation only adds correct verdicts, never loosens a wrong one', () => {
  const ref = '-1/4 解析：设直线 AB 与 y 轴交于点 D，如图，则 D(0,-3)。∵'
  assert.deepEqual(judgeAnswer('-1/4', ref, 'answer'), { isCorrect: true, unrecognized: false })
  // 学生答错时截断通道不得把他判对。
  // 注意：不要用 '1/4' 做对照——'1/4' 与 '-1/4' 会被 extractAndCompare 的
  // "数字集合兜底"判成相等（该兜底会丢负号，是既有缺陷，与本次改动无关）。
  assert.deepEqual(judgeAnswer('3/4', ref, 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('-1/3', ref, 'answer'), { isCorrect: false, unrecognized: false })
})

// 缺陷 5（2026-09-15 用户截图）：科学记数法 `5×10²`（=500）与 `500` 判不等。
// 题：地球到太阳 1.5×10⁸ km、光速 3×10⁸ m/s，求光行时间 —— 学生答 `5×10²`，参考 `500`。
// prepareMathExpr 两处缺口，缺一个都判不对：
//   ① 上标归一正则的基底只认「字母 / 右括号」（`x²` 能转），**数字基底漏了**：
//      `10²` 里的 `²` 原样保留 → new Function 抛 SyntaxError → 数学等价分支恒 false；
//   ② 函数内没有 `×/÷` → `*//` 归一（该归一只在 normalizeAnswer 里，而它不在下游）。
// 实测后果：这道题同批 4 份卷子判等全部判错。
test('scientific notation is equivalent to its decimal value', () => {
  // 学生手写形态 5×10²
  assert.deepEqual(judgeAnswer('5×10²', '500', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('5×10²', '500', 'fill'), { isCorrect: true, unrecognized: false })
  // OCR 另一种写法 5×10^2
  assert.deepEqual(judgeAnswer('5×10^2', '500', 'answer'), { isCorrect: true, unrecognized: false })
  // 反方向：参考侧是科学记数法、学生侧是十进制值（负指数必须包成 **(-4)，否则 JS 语法错误）
  assert.deepEqual(judgeAnswer('-0.00036', '-3.6×10⁻⁴', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('0.00036', '3.6×10⁻⁴', 'fill'), { isCorrect: true, unrecognized: false })
  // 既有能力不得回退
  assert.deepEqual(judgeAnswer('5*10^2', '500', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('x²', 'x^2', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('(x+3)²', '(x+3)^2', 'fill'), { isCorrect: true, unrecognized: false })

  // 不得放水：指数不同 / 数值不同 一律仍判错
  assert.deepEqual(judgeAnswer('5×10³', '500', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('5×10²', '5000', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('6×10²', '500', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('2×10⁻³', '0.02', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 6（2026-09-15 用户截图）：学生答 'y = -2 + bx + c'（含未定义变量 bx）被判对，
// 且对任意参考答案都成立（实测 'bx + c' vs '随便什么文字' 也判对）。
// 根因：isMathEquivalent 的 evaluatedCount++ 在 fn1()/fn2() 调用之前自增——
// 表达式语法合法但引用未定义标识符时，new Function 构造成功、计数 +1、调用抛
// ReferenceError 进 catch；10 个测试点全部如此 → evaluatedCount=10 → return true。
// 修复：只有双侧都成功求出有限数值才算有效测试点。该通道放行的判定只会 true→false
// （保守判错交人工），不存在反向放水。
test('math equivalence must not pass un-evaluable student expressions', () => {
  const ref = 'y=-1/2x²+2x+5/2'
  // 报障原案例：学生答案含未定义变量 bx，与参考完全不等值
  assert.deepEqual(judgeAnswer('y = -2 + bx + c', ref, 'answer'), { isCorrect: false, unrecognized: false })
  // 放水面的极端形态：含未定义变量的答案对任何参考都不再无条件判等
  assert.deepEqual(judgeAnswer('bx + c', '随便什么文字', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('bx + c', 'y=999', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('b + 3', '5', 'fill'), { isCorrect: false, unrecognized: false })

  // 不得误伤：可求值的正确等价写法必须照常判对
  assert.deepEqual(judgeAnswer('y = -1/2x² + 2x + 5/2', ref, 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('y = -1/2x^2 + 2x + 5/2', ref, 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('y = -(1/2)x^2 + 2x + 5/2', ref, 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2a + 3a', '5a', 'fill'), { isCorrect: true, unrecognized: false })

  // 除零等未定义运算：测试点被跳过，但只要还有可求值点就正常比较
  assert.deepEqual(judgeAnswer('1/0', '1', 'fill'), { isCorrect: false, unrecognized: false })
})

// 缺陷 7（2026-09-16 用户截图）：学生答 -1/4√15、参考答案 -√15/4（同一道二次根式化简），
// 数学等价却被判错。**两层根因叠加，缺一层都修不好**：
//   ① prepareMathExpr 用 `\{([^{}]*)\}` 取 LaTeX 参数 ⇒ 参数里只要嵌套一层花括号就整个
//      匹配不上：`\frac{\sqrt{15}}{4}`、`\frac{3\sqrt{2}}{4}`、`x^{2}` 全部残留反斜杠 →
//      new Function 抛 SyntaxError → 数学等价分支恒为 false；
//   ② 参考答案字段存的是答案册整段推导「解：原式=…=-√15/4」，
//      sanitizeReferenceAnswer 只认「解析/因为/所以」这类词，不认链式等式。
// 另有一个同源的隐蔽缺口：JS 规定一元运算符不能直接做幂运算的左操作数，
//   `-x**2`、`-((15))**0.5/4` 都是 SyntaxError —— `-√15/4` 展开后正是这个形态，
//   `-x²` 这类含负号的幂答案也全中招（同样让数学等价求不出值）。
// 修复：expandLatexCommands 递归解析花括号配对 + wrapUnaryPowerExpr 给「一元符号+幂」
//   加括号 + sanitizeReferenceAnswer 增加链式等式末段通道。
// 全库对照（1126 题）：false→true 5 条且全部真阳性，true→false 0 条，零放水。
test('nested LaTeX fractions/roots, unary-minus powers and chained-equation references', () => {
  // —— 报障原案例（真实库数据：0e1d4de7 q19）——
  const chainRef = '解：原式=\\sqrt{15}-\\frac{3}{2}\\sqrt{15}+\\frac{1}{4}\\sqrt{15}=-\\frac{\\sqrt{15}}{4}.'
  assert.deepEqual(judgeAnswer('= -1/4√15', chainRef, 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(
    judgeAnswer('=√15-(6/4√15-1/4√15)\n=√15-5/4√15\n=-1/4√15', chainRef, 'answer'),
    { isCorrect: true, unrecognized: false }
  )

  // —— 嵌套参数的 LaTeX 等价写法（此前一律判错）——
  assert.deepEqual(judgeAnswer('-\\frac{1}{4}\\sqrt{15}', '-\\frac{\\sqrt{15}}{4}', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{1}{2}\\sqrt{\\frac{1}{12}}', '\\frac{\\sqrt{3}}{12}', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{3}{4}\\sqrt{2}', '\\frac{3\\sqrt{2}}{4}', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{2\\sqrt{3}}{3}', '\\frac{2}{\\sqrt{3}}', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\frac{1}{4}\\sqrt{15}', '\\frac{\\sqrt{15}}{4}', 'answer'), { isCorrect: true, unrecognized: false })
  // TeX 单字符参数简写 \frac14
  assert.deepEqual(judgeAnswer('-\\frac14\\sqrt{15}', '-\\frac{\\sqrt{15}}{4}', 'answer'), { isCorrect: true, unrecognized: false })
  // LaTeX 幂与乘号：x^{2}、5\times10^{2}
  assert.deepEqual(judgeAnswer('\\frac{1}{2}x^{2}+2x+\\frac{5}{2}', '0.5x^2+2x+2.5', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('5\\times10^{2}', '500', 'answer'), { isCorrect: true, unrecognized: false })
  // \left \right 只是定界符尺寸标记
  assert.deepEqual(judgeAnswer('\\left(\\frac{1}{2}\\right)^{2}', '\\frac{1}{4}', 'fill'), { isCorrect: true, unrecognized: false })
  // 一元负号 + 幂（JS 语法错误形态）
  assert.deepEqual(judgeAnswer('-x²', '-x^2', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('-\\sqrt{2}', '-2^{0.5}', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('-\\frac{1}{3}(x+3)^2', '-1/3(x+3)²', 'fill'), { isCorrect: true, unrecognized: false })

  // —— 混合数语义不得被破坏：2\frac{1}{3} 是真混合数 7/3，不是 2×(1/3) ——
  assert.deepEqual(judgeAnswer('2\\frac{1}{3}', '7/3', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2\\frac{1}{3}', '2/3', 'fill'), { isCorrect: false, unrecognized: false })

  // —— 不得放水：真不等仍判错 ——
  assert.deepEqual(judgeAnswer('-\\frac{1}{4}\\sqrt{15}', '-\\frac{\\sqrt{15}}{2}', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('-\\frac{1}{4}\\sqrt{15}', '\\frac{\\sqrt{15}}{4}', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('\\sqrt{15}', '\\frac{\\sqrt{60}}{4}', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('-x²', 'x^2', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('5\\times10^{2}', '5000', 'answer'), { isCorrect: false, unrecognized: false })
})

// 链式等式截断通道的五道闸门（2026-09-16 落地；全库回测 14 命中 / 4 翻转 / 零放水）。
// 第②道闸门「首段必须是叙述前缀」是回测中补的：没有它，普通方程 `y=x^2+2x=0`
// 会被截成末段 `0`，学生写个 `0` 就被放行 —— 属于典型放水形态。
test('sanitizeReferenceAnswer truncates chained equations to their final segment', () => {
  // 命中：答案册整段推导，首段是「解：原式」这类叙述前缀，末段是纯数学答案
  assert.equal(
    sanitizeReferenceAnswer('解：原式=\\sqrt{15}-\\frac{3}{2}\\sqrt{15}+\\frac{1}{4}\\sqrt{15}=-\\frac{\\sqrt{15}}{4}.'),
    '-\\frac{\\sqrt{15}}{4}'
  )
  assert.equal(sanitizeReferenceAnswer('解：原式=3+4=7'), '7')

  // 闸门①：只有 2 段（普通方程，不是推导链）不截断
  assert.equal(sanitizeReferenceAnswer('y=x^2+2x'), 'y=x^2+2x')
  // 闸门②：首段是纯数学式（普通方程）不截断，否则末段会被当成答案放水
  assert.equal(sanitizeReferenceAnswer('y=x^2+2x=0'), 'y=x^2+2x=0')
  // 闸门③：末段含中文不截断
  assert.equal(sanitizeReferenceAnswer('解：原式=3+4=等于7'), '解：原式=3+4=等于7')
  // 闸门④：倒数第二段含中文（夹叙夹议的假链）不截断
  assert.equal(sanitizeReferenceAnswer('解：原式=甲是3=7'), '解：原式=甲是3=7')
  // 闸门⑤：末段过长（不像答案本体）不截断
  const longTail = '解：原式=1+1=' + '1+'.repeat(20) + '1'
  assert.equal(sanitizeReferenceAnswer(longTail), longTail)

  // 既有能力不得回退：解析标记截断照旧
  assert.equal(sanitizeReferenceAnswer('-1/4 解析：设直线 AB 与 y 轴交于点 D，如图'), '-1/4')
  assert.equal(sanitizeReferenceAnswer('y = -1/3(x + 3)²'), 'y = -1/3(x + 3)²')
})

// 「等式（即 中文结论）」参考形态必须转人工，而不是硬判错（2026-10-10 用户截图题 #11）。
// 根因：参考 "DA² = DB·DC（即 DA 是 DB、DC 的比例中项）" 收窄后只剩括号里的中文叙述，
// 学生写的也是中文结论句 ⇒ 字面/公式/量纲三条通道同时失效 ⇒ 恒判错。
// 本质是「判不出」，必须落 unrecognized；全库 2941 条里只有 1 条命中该形态。
test('reference written as equation plus prose conclusion is unverifiable, not wrong', () => {
  const DSup = String.fromCharCode(0x00B2) // ²
  const midDot = String.fromCharCode(0x00B7) // ·
  const lparen = String.fromCharCode(0xFF08) // （
  const rparen = String.fromCharCode(0xFF09) // ）
  const ji = String.fromCharCode(0x5373)      // 即
  const ref = `DA${DSup} = DB${midDot}DC${lparen}${ji} DA 是 DB${lparen}DC${rparen}的比例中项${rparen}`

  assert.equal(detectUnverifiableReference(ref), 'unverifiable_reference')
  assert.match(describeUnverifiableReference(ref), /等式（即中文结论）/)

  // 完整证明过程（用户案例）：判不出 → 转人工，不是判错
  const student = [
    String.fromCharCode(0x2234) + String.fromCharCode(0x25B3, 0x0043, 0x0044, 0x0041) +
      String.fromCharCode(0x223D, 0x25B3, 0x0041, 0x0044, 0x0042),
    String.fromCharCode(0x2235, 0x0044, 0x0041, 0x002F, 0x0044, 0x0042, 0x0020, 0x003D, 0x0020, 0x0044, 0x0043, 0x002F, 0x0044, 0x0041),
  ].join('\n')
  assert.deepEqual(judgeAnswer(student, ref, 'answer'), { isCorrect: null, unrecognized: true })

  // 反例①：括号内是**数字换算**，必须仍能判对（闸门不得误伤可核对的答案）
  assert.equal(detectUnverifiableReference('23/20' + lparen + ji + ' 1又3/20' + rparen), null)
  assert.deepEqual(judgeAnswer('23/20', '23/20' + lparen + ji + ' 1又3/20' + rparen, 'answer'),
    { isCorrect: true, unrecognized: false })
  // 反例②：普通答案全部不受影响
  assert.equal(detectUnverifiableReference('2 mm'), null)
  assert.equal(detectUnverifiableReference('500 cm' + String.fromCharCode(0xFF0C) + ' 80 cm' + String.fromCharCode(0xB2)), null)
  assert.deepEqual(judgeAnswer('2', '2', 'answer'), { isCorrect: true, unrecognized: false })
  // 反例③：闸门只拦"判不出"，不得把这类参考变成放水通道
  //（参考不可核对时一律 unrecognized，绝不返回 true）
  for (const stu of ['', '乱写', 'DA 是 DB 的中项', 'DA/DB = 3']) {
    const r = judgeAnswer(stu, ref, 'answer')
    assert.equal(r.isCorrect, null, `学生答案「${stu}」不应被判对`)
    assert.equal(r.unrecognized, true)
  }
})

// 「多行推导 + 末行结论」的收窄残渣导致假错（2026-10-10 用户截图题 #3/#4）。
// 根因：narrowToFinalAnswer 按「最后一个 =」切分时，切点落在推导中间一行，
// 该行的计算结果 "40．" 连同下一行结论一起留下；逗号切分后它成了独立一段，
// 段数与参考（两段）对不上，逐项比对与数字兜底依次失效。
// 两处配套修复：① narrowToFinalAnswer 丢弃「切后首行是纯数字」的残渣行；
// ② 多答案分支补一轮「收窄后段数变多且逐段等值才判对」的重试。
test('multiline derivation keeps only the conclusion line when the split leaves a bare-number residue', () => {
  const NL = '\n'
  const ju = String.fromCharCode(0xFF0E)      // ．（答案册原文用的是全角句点，不是「。」）
  const comma = String.fromCharCode(0xFF0C)   // ，
  const cm2 = String.fromCharCode(0x00B2)      // ²

  // 用户案例：周长相差 60cm，结论「一个为100cm，一个为40cm」
  const stu3 = [
    '设一个为x，另一个为x-60' + ju,
    '∴ x/(x-60) = 35/14' + ju,
    '14x = 35x - 2100' + ju,
    '2100 = 21x，x = 100' + ju,
    '∴ x-60 = 100-60 = 40' + ju,
    '一个为100cm，一个为40cm',
  ].join(NL)
  assert.deepEqual(judgeAnswer(stu3, '100 cm' + comma + ' 40 cm', 'answer'),
    { isCorrect: true, unrecognized: false })

  // 同型：面积相差 420cm²（结论行带平方单位）
  const stu4 = [
    '设一个面积为x cm' + cm2 + '，则另一个为x-420 cm' + cm2 + ju,
    '∴ x/(x-420) = (35/14)' + cm2 + ju,
    '∴ x-420 = 500-420 = 80' + ju,
    '一个为500cm' + cm2 + '，一个为80cm' + cm2,
  ].join(NL)
  assert.deepEqual(judgeAnswer(stu4, '500 cm' + cm2 + comma + ' 80 cm' + cm2, 'answer'),
    { isCorrect: true, unrecognized: false })

  // 反例①：结论里的数值错了必须仍判错（不得因为丢弃残渣而放行）
  const wrong3 = stu3.replace('= 40' + ju, '= 50' + ju).replace('一个为40cm', '一个为50cm')
  assert.deepEqual(judgeAnswer(wrong3, '100 cm' + comma + ' 40 cm', 'answer'),
    { isCorrect: false, unrecognized: false })

  // 反例②：残渣行本身就是唯一答案（单行）时不能被丢
  assert.deepEqual(judgeAnswer('42', '42', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('42', '43', 'answer'), { isCorrect: false, unrecognized: false })

  // 反例③：首行含文字的推导不受影响（"答:" 形态与叙述结论保持原行为）
  const nar = '解：48÷3=16（岁），16-2=14（岁）' + NL + '答：最小的是14岁，最大的是18岁。'
  assert.deepEqual(judgeAnswer(nar, '14岁，18岁', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('4/9 答:占全班4/9。', '4/9', 'answer'), { isCorrect: true, unrecognized: false })
})

// 单位量纲不对称导致正确答案判错（2026-10-10 用户截图题 #10 零件厚度 2mm）。
// 根因：parseValueWithUnit 的单位正则要求**以数字开头**，
//   参考 "2 mm" → 命中 → 2×0.001 = 0.002（毫米基准）
//   学生「零件的厚度为2mm」→ 不命中 → 剥非数字字符 → 2（裸值，无单位）
// 同一个 2mm 被换算到两个不同基准 ⇒ isNumericEquivalent 恒 false。
// 修复：正则允许不含数字/运算符的中文叙述前缀，但**仍只在 UNIT_BASE 命中时才换算**。
test('units are converted consistently even with a Chinese narration prefix', () => {
  const NL = '\n'
  const ffDot = String.fromCharCode(0xFF0E)  // ．
  const cm2 = String.fromCharCode(0x00B2)    // ²

  // 用户案例：交叉卡钳量零件厚度
  const stu = [
    '在△OCD与△OAB中，',
    'OC/OA = OD/OB，∠AOB = ∠COD，',
    '∴ △OCD∽△OAB，',
    '∴ OC/OA = OD/OB = CD/AB = 1/3' + ffDot,
    '代入得：7/AB = 1/3，AB = 21' + ffDot,
    '∴ x = (25-21)/2 = 4/2 = 2' + ffDot,
    '答：零件的厚度为2mm' + ffDot,
  ].join(NL)
  assert.deepEqual(judgeAnswer(stu, '2 mm', 'answer'), { isCorrect: true, unrecognized: false })

  // 量纲换算真值表：放宽正则后跨单位换算必须依然成立
  assert.deepEqual(judgeAnswer('2mm', '2 mm', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2 cm', '20 mm', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('1 m', '100 cm', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('3 km', '3000 m', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('2 L', '2000 mL', 'answer'), { isCorrect: true, unrecognized: false })

  // 反例①：带叙述前缀但数值不同，仍必须判错（不得因放宽而放水）
  assert.deepEqual(judgeAnswer('零件的厚度为5mm', '2 mm', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('零件的厚度为2mm', '3 mm', 'answer'), { isCorrect: false, unrecognized: false })

  // 反例②：字母变量/根号不得被误当单位（DM、X 不在 UNIT_BASE 里）
  assert.deepEqual(judgeAnswer('3X', '3x', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer(String.fromCharCode(0x221A) + '15x', String.fromCharCode(0x221A) + '15 x', 'answer'),
    { isCorrect: true, unrecognized: false })

  // 反例③：平方单位与一次单位语义不同，学生把「半径」答成「面积」必须判错。
// 库里真实样本（322c4489）整段推导 + 答:句形态下，修复前被extractAndCompare
  // 的数字兜底放水（两侧都退化成 5），修复后量纲层能区分 cm² 与 cm ⇒ 判错。
  // ⚠️ 已知残留缺口：同样两条的**短形态**（"面积为√5 cm²" vs "…半径√5 cm"）
  // 仍会被数字兜底放水 —— 属 extractAndCompare 的既有宽松通道，独立任务，本次不修。
  assert.deepEqual(judgeAnswer([
    '设小圆面积 x cm' + cm2 + '。',
    '圆环 2x cm' + cm2 + '。',
    '(' + String.fromCharCode(0x221A) + '15)' + String.fromCharCode(0x00B2) + String.fromCharCode(0x03C0, 0x003D, 0x0020) + '3x',
    '15' + String.fromCharCode(0x03C0) + ' = x',
    String.fromCharCode(0x221A) + '(5' + String.fromCharCode(0x03C0) + '/' + String.fromCharCode(0x03C0) + ') = ' + String.fromCharCode(0x221A) + '5 cm' + cm2,
    '答：面积为' + String.fromCharCode(0x221A) + '5 cm' + cm2 + '。',
  ].join(NL), '小圆的半径是' + String.fromCharCode(0x221A) + '5 cm.', 'answer'),
    { isCorrect: false, unrecognized: false })

  // 既有行为不得回退
assert.deepEqual(judgeAnswer('2', '2', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('1/2', '0.5', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('x=3', '3', 'answer'), { isCorrect: true, unrecognized: false })
})

// 几何证明结论的「等式 ⇔ 中文」互为表述，两个方向都要判不出（2026-10-10）。
// 根因：答案册对同一个证明结论有两种写法（等式 AD²=AF·AB / 中文「AD 是…的比例中项」），
// 判等层无法验证二者的几何等价 —— 写等式判对、写中文判错，而**正确的中文结论
// 与写反了对象的中文结论同样无法区分**，属「判不出」而非「判错」。
//   · 方向① 参考是中文结论 → GEOMETRY_PROSE_CONCLUSION_RE（上一组用例已覆盖）
//   · 方向② 参考是纯等式、学生写中文结论 → isProseConclusionAgainstEquation
test('geometry prose conclusion is unverifiable in both directions', () => {
  const NL = '\n'
  const sup2 = String.fromCharCode(0x00B2)   // ²
  const midDot = String.fromCharCode(0x00B7) // ·

  // 方向①：参考是中文结论
  assert.equal(detectUnverifiableReference('AD是线段AF、AB的比例中项'), 'unverifiable_reference')
  assert.equal(detectUnverifiableReference('线段DA是线段DB、DC的比例中项'), 'unverifiable_reference')
  assert.match(describeUnverifiableReference('AD是线段AF、AB的比例中项'), /几何证明的中文结论/)

  // 方向②：参考是纯等式，学生写中文结论（库里82859a8c 的形态）
  const eqRef = 'AD' + sup2 + '=AF' + midDot + 'AB'
  const proseStu = [
    String.fromCharCode(0x8BC1, 0x660E, 0xFF1A) + ' DE // BC',
    String.fromCharCode(0x2234) + ' AD/AF = AB/AD',
    String.fromCharCode(0x5373) + ' AD' + sup2 + ' = AF' + midDot + 'AB',
    String.fromCharCode(0x2234) + ' 线段AD是线段AF、AB的比例中项',
  ].join(NL)
  assert.deepEqual(judgeAnswer(proseStu, eqRef, 'answer'), { isCorrect: null, unrecognized: true })
  // 中文结论把对象写反了 —— 同样判不出，绝不能放水成判对
  assert.deepEqual(
    judgeAnswer(String.fromCharCode(0x2234) + ' 线段DB是线段DA、DC的比例中项', eqRef, 'answer'),
    { isCorrect: null, unrecognized: true })

  // 学生写纯等式（与参考逐字相同）仍必须判对，闸门不得误伤
  assert.deepEqual(judgeAnswer(eqRef, eqRef, 'answer'), { isCorrect: true, unrecognized: false })
  // 反例：普通答案全部不受影响（含汉字但不是「是线段…」句式、无等号、非纯等式参考）
  const same = [
    ['2 mm', '2 mm'],
    ['x=3', '3'],
    ['3, 4', '3, 4'],
    ['AD=5', 'AD=5'],
    ['线段AB=5cm', '线段AB=5cm'],
    ['比例为2:3', '比例为2:3'],
    ['最小的是14岁，最大的是18岁。', '14岁，18岁'],
  ]
  for (const [s, r] of same) {
    assert.deepEqual(judgeAnswer(s, r, 'answer'), { isCorrect: true, unrecognized: false },
      `「${s}」不应被闸门拦`)
  }
})

// ── 方程「解集合」通道回归（2026-10-13 用户截图题 #11）──────────────────
// 学生写完整解题过程 + 最终解声明（x₁=2, x₂=1），参考只写 "x=1或x=2"：
// 最终解完全一致，旧判等层却三个通道全挂（收窄只剩 "1" / 过程数字不⊆参考 / 只认"答:"句）
// ⇒ 判主观题转人工。新增解集合通道把最终解抠出来做无序集合比对，只判 true。
test('equation solution-set channel: process-form student answers with final solutions are auto-judged', () => {
  // 用户本题：过程 + x₁=2, x₂=1 vs x=1或x=2（参考正确、学生过程也对）
  assert.deepEqual(
    judgeAnswer('x²-4x+4+x=2\nx²-3x+2=0\n(x-2)(x-1)=0\nx₁=2\nx₂=1', 'x=1或x=2', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 顺序颠倒：学生 x₁=-5,x₂=-1 vs 参考 x₁=-1，x₂=-5（"或"无顺序语义）
  assert.deepEqual(
    judgeAnswer('(x+5)(x+1)=0\nx₁=-5\nx₂=-1', 'x₁=-1，x₂=-5', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 中形态：无下标，末 3 行内的行首 x=（"(x-2)(x-1)=0" 的 x 前是括号，不得误抓）
  assert.deepEqual(
    judgeAnswer('解：\n(x-2)(x-1)=0\nx=2\nx=1', 'x=1或x=2', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 单解 LaTeX 过程题：原本就能判对，行为不得变化
  assert.deepEqual(
    judgeAnswer('x = \\frac{2\\sqrt{2}}{\\sqrt{10}-2}', 'x=2(√5+√2)/3', 'answer'),
    { isCorrect: true, unrecognized: false })
})

test('equation solution-set channel: never widens the pass gate', () => {
  // 一个对一个错：x₁=2 对、x₂=3 错 → 集合配不上
  assert.deepEqual(
    judgeAnswer('x₁=2，x₂=3', 'x=1或x=2', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 两个解全错
  assert.deepEqual(
    judgeAnswer('x₁=5，x₂=6', 'x=1或x=2', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 符号写错：x₂=-1 vs 参考 x=-3（负号不丢失也配不上）
  assert.deepEqual(
    judgeAnswer('x₁=2，x₂=-1', 'x=2或x=-3', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 学生答 1,2,3 vs 参考 ±√2,±√3,±√5：参考侧无 x= 声明 → 通道不触发
  assert.deepEqual(
    judgeAnswer('x=1 x=2 x=3', '±√2, ±√3, ±√5', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 文字答案：两侧都抓不到解集合 → 不触发
  assert.deepEqual(
    judgeAnswer('可以 3√291=97', '不能', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 纯过程行、无任何最终解声明 → 不触发（"…+x=2" 的过程残渣不得被当成解）
  assert.deepEqual(
    judgeAnswer('x²-4x+4+x=2\nx²-3x+2=0', 'x=1或x=2', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 漏解（只写 x₁=1）：这里是**已知放水**（extractAndCompare 数字集合兜底允许参考多 1 个值）。
  // 2026-10-21 评估过收紧，结论是**不能收紧**：全库对比 24 条 `x=1，x=-2/3`（不带下标）的
  // 学生答案只能被严格提取抓到行尾最后一个解 ⇒ 与「真漏根」无法区分，收紧实测误伤 3 条
  // 正确学生（4775f231 / 6c476498 / a18b58f6）。守恒方向：宁可漏校验，不可误判。
  // 真正被修掉的是「数量相等但配对失败」的假对（见下面 multiSolutionAnswer.test.mjs）。
  assert.deepEqual(
    judgeAnswer('x₁=1', 'x=1或x=2', 'answer'),
    { isCorrect: true, unrecognized: false })
})

// ── 符号表达式 vs 纯数值：数值通道不得放水（2026-10-23 用户截图 #33）──────────
// 截图题：化简 √a² + √(a+b)² - |b-a|，参考 -a-2b。
// 学生把 |a+b| 展开成 +(a+b)（应为 -a-b）：
//   |a| + |a+b| - |b-a|
//   -a + a - b - b + a =        ← 第二项符号错
//   a - 2b
// 旧实现判对，原因是数值通道只认数字：parseValueWithUnit 把字母与**前导负号**一起剥掉，
// "a-2b" 与 "-a-2b" 都算成 2；extractAndCompare 的数字集合同样是 {2} vs {2}。
// 两根支柱：① 收窄到最终答案后再跑一次「只差符号」闸；② 符号表达式 vs 纯数值禁用数值通道。
test('symbolic answers: process-form answer differing only by a sign is judged wrong', () => {
  // 用户截图原样（多行推导 + 末行结论）
  assert.deepEqual(
    judgeAnswer('$|a|+|a+b|-|b-a|$\n$-a+a-b-b+a=a-2b$', '-a-2b', 'answer'),
    { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('a-2b', '-a-2b', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('a - 2b', '-a-2b', 'answer'), { isCorrect: false, unrecognized: false })
})

test('symbolic answers: numeric-only replies never match a symbolic reference', () => {
  // 改前全部判对（数字碰巧相同）：'2'/'x=2' 对 -a-2b、'x=8' 对 5≤x≤8、'0' 对 -5≤x≤0
  assert.deepEqual(judgeAnswer('2', '-a-2b', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('x=2', '-a-2b', 'answer'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('x=8', '5≤x≤8', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('0', '-5≤x≤0', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('√3', '√3(p+q)', 'fill'), { isCorrect: false, unrecognized: false })
  // 反向（学生写符号、参考是纯数值）同样不得靠数字放行
  assert.deepEqual(judgeAnswer('3^(n-2)', '1', 'fill'), { isCorrect: false, unrecognized: false })
})

test('symbolic answers: equivalent notations still pass (do not over-tighten)', () => {
  // 同类项换序
  assert.deepEqual(judgeAnswer('-2b-a', '-a-2b', 'answer'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('3b+2a', '2a+3b', 'answer'), { isCorrect: true, unrecognized: false })
  // LaTeX 与中文括号/√ 混写（全库 5669f82a 实测：整片拦掉会误伤）
  assert.deepEqual(
    judgeAnswer('(x-\\frac{3+\\sqrt{5}}{2})(x-\\frac{3-\\sqrt{5}}{2})', '（x-（3+√5）/2）（x-（3-√5）/2）', 'answer'),
    { isCorrect: true, unrecognized: false })
  // Unicode 上标 vs LaTeX 幂
  assert.deepEqual(judgeAnswer('2²ⁿ+2²ᵐ', '2^{2n}+2^{2m}', 'answer'), { isCorrect: true, unrecognized: false })
  // 带单位 / 分数等价行为不变
  assert.deepEqual(judgeAnswer('5 cm', '5厘米', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('4.8', '24/5', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('x=-2', '-2', 'fill'), { isCorrect: true, unrecognized: false })
})

// ── 「或」连接的多值参考答案 vs 学生分类讨论分支（2026-10-27，负责人截图 #14）──
// 参考 "10或-10"、学生按 ± 分类讨论写完两支结论（∵x=±3 y=±7 … x-y=3-(-7)=10 或 =-3-7=-10）
// 既有通道全部够不着（splitAnswers 不认「或」、解集通道只认 x=/y=）⇒ 解答题只放行判对
// ⇒ 正确学生被挂「AI 未判定」转人工。新通道：或拆支、每支取最后一个 = 右侧、一一配对。
test('multi-value reference joined by 或: case-discussion branches pair up', () => {
  // 负责人截图 #14 原题（questions d53a69e8）：两支结论都对 ⇒ 判对
  assert.deepEqual(
    judgeAnswer('∵x=±3 y=±7\n∴当x=3时y=-7\n∴当x=-3时y=7\nx-y=3-(-7)=10 或\n=-3-7=-10', '10或-10', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 裸重述（学生直接写 10或-10）也判对
  assert.deepEqual(judgeAnswer('10或-10', '10或-10', 'answer'), { isCorrect: true, unrecognized: false })
  // 分支书写顺序无语义（解集无序）
  assert.deepEqual(
    judgeAnswer('x-y=(-3)-7=-10 或 x-y=3-(-7)=10', '10或-10', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 分数等价经 isMathEquivalent 配对
  assert.deepEqual(judgeAnswer('a=1/2 或 a=0.5', '0.5或1/2', 'answer'), { isCorrect: true, unrecognized: false })
})

test('multi-value reference joined by 或: wrong/missing branches never pass', () => {
  // 只差负号的分支配不上（配对判据带符号）：学生第二支算成 +10
  assert.deepEqual(
    judgeAnswer('x-y=3-(-7)=10 或 x-y=(-3)-(-7)=10', '10或-10', 'answer'),
    { isCorrect: false, unrecognized: false })
  // 少写一支（支数不等）不判对
  assert.deepEqual(judgeAnswer('x-y=3-(-7)=10', '10或-10', 'answer'), { isCorrect: false, unrecognized: false })
  // 多写一支不判对
  assert.deepEqual(judgeAnswer('a=1 或 a=2 或 a=3', '1或2', 'answer'), { isCorrect: false, unrecognized: false })
  // 分支值配不上
  assert.deepEqual(judgeAnswer('a=1 或 a=3', '1或2', 'answer'), { isCorrect: false, unrecognized: false })
  // 参考含等式（解集形态 x=1或x=2）不走本通道，仍由解集通道裁决 —— 行为不变
  assert.deepEqual(
    judgeAnswer('x²-3x+2=0\nx₁=2\nx₂=1', 'x=1或x=2', 'answer'),
    { isCorrect: true, unrecognized: false })
  // 学生没写「或」（键值叙述列点形态）不进本通道：老师已确认的判错不得翻案
  // （questions 5004c09a：参考 21或-21、学生逐支算的是 x-y，is_correct=false 为老师终审结论）
  assert.deepEqual(
    judgeAnswer('x=±3 y=±7\nx=3 y=7 3-7=-4 √\nx=-3 y=-7 -3-(-7)=4 ×\nx=3 y=-7 3-(-7)=10 ×\nx=-3 y=7 -3-7=-10 √', '21或-21', 'answer'),
    { isCorrect: false, unrecognized: false })
})

// ── 因式分解因子换序（2026-12-10，负责人截图）──────────────────────────────
// 题：因式分解 y²-x²y=__。学生 (y-x²)y、参考 y(y-x²)，乘法交换律下等价却判错。
// 根因：prepareMathExpr 漏补「字母(」隐式乘号，y(y-x**2) 被 JS 当函数调用求不出值。
// 同批修复：isMathEquivalent 代入测试原先所有变量共用同一值，x-y 与 0、x/y 与 1
// 会被误判等价；改为每轮各变量错位取互不相同的值。
test('factor order swap: letter-paren implicit multiplication judges equivalent', () => {
  // 负责人截图原题（双向都要对）
  assert.deepEqual(judgeAnswer('(y-x²)y', 'y(y-x²)', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('y(y-x²)', '(y-x²)y', 'fill'), { isCorrect: true, unrecognized: false })
  // 同型：单字母因子贴括号
  assert.deepEqual(judgeAnswer('a(b+c)', '(b+c)a', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('x(x+1)', 'x²+x', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('3a(b-c)', '3(b-c)a', 'fill'), { isCorrect: true, unrecognized: false })
  // 符号写反不得放行
  assert.deepEqual(judgeAnswer('y(y-x²)', 'y(y+x²)', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('a(b+c)', 'a(b-c)', 'fill'), { isCorrect: false, unrecognized: false })
})

test('math equivalence: distinct variables must not collapse to one test value', () => {
  // 旧实现所有变量同值代入 ⇒ 以下真错答案曾被判等价
  assert.deepEqual(judgeAnswer('x-y', '0', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('x/y', '1', 'fill'), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('a-b', '0', 'fill'), { isCorrect: false, unrecognized: false })
  // 真恒等式不受影响
  assert.deepEqual(judgeAnswer('x²-y²', '(x+y)(x-y)', 'fill'), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('a+b', 'b+a', 'fill'), { isCorrect: true, unrecognized: false })
})

// ── 选词填空字母↔选项文字（2026-12-10，陆晨曦 6AU6 长城题）──────────────────
// 学生写选项文字 name、参考答案是字母 A，options=[name,build,...]，曾判错。
test('choice letter vs option text judges via options mapping', () => {
  const opts = ['name', 'build', 'protect', 'seen', 'time', 'carry']
  assert.deepEqual(judgeAnswer('name', 'A', 'choice', opts), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('A', 'name', 'choice', opts), { isCorrect: true, unrecognized: false })
  assert.deepEqual(judgeAnswer('build', 'A', 'choice', opts), { isCorrect: false, unrecognized: false })
  assert.deepEqual(judgeAnswer('name', 'B', 'choice', opts), { isCorrect: false, unrecognized: false })
  // 无选项表时不猜映射，维持旧口径
  assert.deepEqual(judgeAnswer('name', 'A', 'choice'), { isCorrect: false, unrecognized: false })
  // 选项带字母前缀的存法同样认
  assert.deepEqual(judgeAnswer('to take', 'C', 'choice', ['A. take', 'B. taking', 'C. to take', 'D. took']),
    { isCorrect: true, unrecognized: false })
})

// ── 干净解集可自动判错（2026-12-15，负责人截图 Day04 第 6 题）────────────
// 用配方法解 2x²-8x-1=0：学生两根 (4±√22)/2、参考两根 2±3√2/2。
// 两侧都是完整解集、都能算成数值且确实不等 ⇒ 这是算出来的不等，
// slim 主观题分支据此自动判错，不再挂「AI未判定」转人工。
test('decisive solution-set mismatch: clean two-root answers that differ numerically', () => {
  const student = String.raw`$x_1 = \frac{4+\sqrt{22}}{2}, x_2 = \frac{4-\sqrt{22}}{2}$`
  const reference = String.raw`$x_1 = 2 + 3\frac{\sqrt2}{2}, x_2 = 2 - 3\frac{\sqrt2}{2}$`
  assert.equal(isDecisiveSolutionSetMismatch(student, reference), true)
  assert.deepEqual(judgeAnswer(student, reference, 'answer'), { isCorrect: false, unrecognized: false })
  // ± 合并写法同样认
  assert.equal(isDecisiveSolutionSetMismatch('x=(4±√22)/2', 'x₁=2+3√2/2，x₂=2-3√2/2'), true)
  // 过程 + 末行结论：以末行为准
  assert.equal(isDecisiveSolutionSetMismatch(
    'x²-4x=1/2\n(x-2)²=9/2\nx₁=(4+√22)/2，x₂=(4-√22)/2', 'x₁=2+3√2/2，x₂=2-3√2/2'), true)
  // 数字袋子不得翻盘：x₁=3，x₂=2 对 x=2±1（两根 3、1）是错解
  assert.equal(isDecisiveSolutionSetMismatch('x1=3, x2=2', 'x=2±1'), true)
  assert.deepEqual(judgeAnswer('x1=3, x2=2', 'x=2±1', 'answer'), { isCorrect: false, unrecognized: false })
})

test('decisive solution-set mismatch: anything not clean/numeric stays manual', () => {
  // 答对（换序 / 等价写法）不是 mismatch
  assert.equal(isDecisiveSolutionSetMismatch('x₁=2-3√2/2，x₂=2+3√2/2', 'x₁=2+3√2/2，x₂=2-3√2/2'), false)
  assert.equal(isDecisiveSolutionSetMismatch(
    String.raw`$x_1=\frac{4+3\sqrt2}{2}, x_2=\frac{4-3\sqrt2}{2}$`,
    String.raw`$x_1=2+\frac{3\sqrt2}{2}, x_2=2-\frac{3\sqrt2}{2}$`), false)
  // 少写一根、含参数、参考不可核对、学生是叙述过程 —— 一律不自动判错
  assert.equal(isDecisiveSolutionSetMismatch('x1=(4+√22)/2', 'x1=2+3√2/2, x2=2-3√2/2'), false)
  assert.equal(isDecisiveSolutionSetMismatch('x1=1+m, x2=1-m', 'x1=2+m, x2=2-m'), false)
  assert.equal(isDecisiveSolutionSetMismatch('x1=1, x2=2', '证明略'), false)
  assert.equal(isDecisiveSolutionSetMismatch('证明过程很长，结论是x1=3, x2=2', 'x=2±1'), false)
  // 过程里试写的中间根不能盖过末行正确结论
  assert.equal(isDecisiveSolutionSetMismatch('x₁=3，x₂=2\n∴x=3或x=1', 'x=3或x=1'), false)
})
