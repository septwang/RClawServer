---
name: create_and_edit_office_document
description: 创建与编辑 Office 文档（Word、Excel、PPT）。两大功能：① 新建：编写完整 JS 脚本描述文档（内容+布局+样式），调用 write_office 生成；② 修改/重写：先找 .officescript/ 里的原脚本微调重跑，没脚本（非本 Agent 生成）则 parse_office 解析后从零写。生成后必须检查结构统计与内容是否符合用户要求，确认无误后发送文件给用户。
overview: 用 JS 脚本描述整个文档（唯一的真相源），write_office 工具负责存档脚本（.officescript/）、执行脚本、返回结构统计。脚本永不删除，可复用修改。执行后必须进行两级检查（工具返回的结构统计 + parse_office 内容核对），全部通过才能发送给用户。
use_cases:
  - 生成销售报告、工作总结、合同文档
  - 将数据整理成 Excel 表格
  - 制作演示文稿、幻灯片
  - 修改或重写之前生成的 Office 文档
  - 修改用户上传的 Office 文档（先解析内容再重写）
---

## 核心机制（必须理解）

- Agent 编写【完整 JS 脚本字符串】作为 write_office 的 script 参数
- 脚本 = 文档的全部：内容、布局、样式、图片引用
- 工具只做四件事：存档脚本（.officescript/）→ node 执行 → 返回结构统计 → 脚本永不删除（可复用修改）
- 脚本执行环境：容器 /app/node_modules 提供 `pptxgenjs`(PPT) / `docx`(Word) / `exceljs`(Excel)
- **输出路径约定**：脚本内把主输出写到 `process.argv[2]`（工具传入的绝对路径）
- **脚本必须是 ESM**：顶部 `import` 语句；用 `await` 写出文件

## Project 模式（重要）

如果文件属于某个 Project，调用文件工具时必须额外传 `project_id: "<项目id>"`（不要把它拼进 filename）：

- `write_office`、`parse_office`、`read_file`、`send_media` 都传同一个 `project_id`
- 输出在 `/workspace/project/<project_id>/<filename>`，脚本在 `/workspace/project/<project_id>/.officescript/<filename>.mjs`
- 用 `read_file` 读脚本时，`filename` 用相对 Project 根的 `.officescript/<文件名>.mjs`，并带同一个 `project_id`
- 脚本里引用图片等资源：Project 模式用 `/workspace/project/<project_id>/xxx.png`，不是 `/workspace/group/media`
- 不传 `project_id` 才是私有文件，路径还是 `/workspace/group/media`

### ⚠️ 库 import 必须用绝对路径（关键！）

脚本存放在 `/workspace/group/media/.officescript/`（Project 模式是 `/workspace/project/<project_id>/.officescript/`）下，node 的 ESM `import` 会**从脚本位置向上**找
node_modules（.officescript → media → group → workspace → /），永远到不了 `/app/node_modules`。
所以 **import 三个库时必须写容器里的绝对路径**：

```
# PPT（pptxgenjs 4.0.1，ESM 入口）
import PptxGenJS from '/app/node_modules/pptxgenjs/dist/pptxgen.es.js';

# Excel（exceljs 4.4.0，Node 入口）
import ExcelJS from '/app/node_modules/exceljs/lib/exceljs.nodejs.js';

# Word（docx 8.5.0，ESM 入口）
import { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType } from '/app/node_modules/docx/build/index.mjs';
```

如果容器部署路径不是 /app（未来变化），按实际 node_modules 位置调整这三个路径即可。

## 功能判定（第一步必须做：新建 or 修改）

本技能包含**两个功能**，接到用户请求后先判定走哪条：

### 功能一：新建文档

用户要**新生成**一个文件（没有指定已有文件要改）：
- 直接走"执行步骤"：确认类型/风格 → 从零写脚本 → write_office 生成

### 功能二：修改 / 重写已有文档

用户明确要改**某个已有文件**（"把报告改一下"、"PPT 加一页"、"改下这个表格的数据"）：
1. **先找脚本**：用 search_file 或 scan_files 查 `.officescript/` 下有没有
   对应脚本（私有：`/workspace/group/media/.officescript/<文件名>.mjs`；Project 模式：`/workspace/project/<project_id>/.officescript/<文件名>.mjs`）
2. **有脚本** → 说明该文件是本 Agent 之前生成的 →
   读原脚本 → 按用户需求**只改局部**（改数据/文本、加减页、调坐标颜色，保持其余不变）
   → 用**同一个 filename** 调 write_office 同名覆盖重跑
3. **没脚本** → 说明原始文件**不是本 Agent 写的**（用户上传/外部文件）→
   先用 `parse_office` 解析文件内容 → 基于解析结果**从零写新脚本**
   → 用**同一个 filename** 调 write_office 生成（同名覆盖）

⚠️ 修改流程注意：
- 改脚本时检查引用的资源（图片等绝对路径）还在不在，删了会执行失败
- 修改也走 write_office，与新建完全相同的工具和检查流程

## 脚本生命周期（必须理解）

脚本**永不删除**——每次调用 write_office 都会把脚本存档到
`/workspace/group/media/.officescript/<office文件名>.mjs`（Project 模式是 `/workspace/project/<project_id>/.officescript/<office文件名>.mjs`），与输出文件一一对应。

| 情况 | 脚本存档 | 返回 |
|------|----------|------|
| 执行成功 + 输出文件已生成 | **保留**（.officescript/ 下） | `success: true` + `structure` + `scriptPath` |
| 执行失败（退出码非 0 / 超时） | **保留**（.officescript/ 下） | `success: false` + `error` + `scriptPath` |
| 执行成功但没生成输出文件 | **保留**（.officescript/ 下） | `success: false` + `error` + `scriptPath` |

- 脚本 = 该 office 文件的**源文件**。用户后续要修改这个文件时，
  agent 找到原脚本做**局部微调**，而不是从零重写整个脚本（布局/风格天然保持一致）
- 同名 filename 重新生成 → **覆盖**旧脚本（同名覆盖原则）
- 脚本路径：`/workspace/group/media/.officescript/<文件名>.mjs`（Project 模式：`/workspace/project/<project_id>/.officescript/<文件名>.mjs`）；以工具返回的 `scriptPath` 为准

## 库接口与能力（写脚本前先读这一节）

### pptxgenjs（PPT，版本 4.0.1）

能力：完整的演示文稿——任意页面尺寸、形状（矩形/圆角矩形/椭圆等）、文本框、图片、背景、颜色、字体、对齐、行距、页码、页眉页脚、图表（chart 可选）。

常用 API：
| 用法 | 说明 |
|------|------|
| `new PptxGenJS()` + `pptx.defineLayout({name,width,height})` + `pptx.layout='WIDE'` | 建演示文稿，自定义页面尺寸（英寸） |
| `pptx.addSlide()` | 新增一页，返回 slide 对象 |
| `slide.background = { color: '0F1B2A' }` | 页面背景色（6位hex无#） |
| `slide.addShape('rect', {x,y,w,h, fill:{color}, line:{color,width}})` | 矩形/色条/分隔线（line 可省略） |
| `slide.addShape('roundRect', {..., rectRadius: 0.1})` | 圆角矩形（卡片），rectRadius 是圆角半径（英寸） |
| `slide.addText(str/数组, {x,y,w,h, fontSize, color, bold, align, fontFace, lineSpacingMultiple})` | 文本；多行用数组+元素内 `options:{breakLine:true}` |
| `slide.addImage({path, x,y,w,h})` | 插图，必须显式给 h（保持比例，见坑3） |
| `await pptx.writeFile({fileName: process.argv[2]})` | 写出文件（必须用 process.argv[2]） |

页面设计套路（专业感）：
- 封面：全屏背景 + 主题色竖条 + 大标题 + 副标题 + 底部信息
- 章节页：左侧主题色竖条 + "第X章" + 大标题 + 副标题 + 评分/章节徽章
- 内容页：统一页头（色条+章节名+标题+分隔线）+ 卡片网格 + 页码
- 卡片：圆角矩形底 + 顶部主题色条 + 标题 + 正文，卡片间距一致
- 配色建议 3~4 色：背景深色 + 主色（强调）+ 副色 + 文字亮色/灰色

### exceljs（Excel，版本 4.4.0）

能力：多 sheet、合并单元格、单元格样式（字体/填充/边框/对齐）、数字格式、公式、条件格式、数据验证、注释、冻结窗格、自动筛选、打印设置、图片。**不支持**图表（用条件格式色阶替代视觉呈现）。

常用 API：
| 用法 | 说明 |
|------|------|
| `new ExcelJS.Workbook()` + `wb.addWorksheet('名', {views, pageSetup})` | 建工作簿和 sheet |
| `ws.mergeCells('A1:F1')` + 给左上角 cell 赋值/样式 | 合并标题 |
| `ws.getCell('A1').value/font/fill/alignment/border/numFmt` | 单元格内容与样式 |
| `cell.value = { formula: 'SUM(C4:C11)' }` | 公式 |
| `ws.addConditionalFormatting({ref:'E4:E11', rules:[...]})` | 条件格式（cellIs 阈值 / colorScale 色阶） |
| `ws.dataValidations.add('H4:H11', {type:'list', formulae:['"a,b"']})` | 下拉数据验证 |
| `ws.getCell('E4').note = {texts:[{text:'...'}]}` | 单元格注释 |
| `ws.autoFilter = {from:'A3', to:'H11'}` | 自动筛选 |
| `ws.views = [{state:'frozen', ySplit:3, xSplit:1}]` | 冻结窗格 |
| `await wb.xlsx.writeFile(process.argv[2])` | 写出文件 |

设计套路：合并大标题 + 说明行 + 表头（深色底白字）+ 斑马纹数据行 + 合计行（加粗主题色）+ 达成率列百分比格式 + 关键列条件格式着色 + 状态列下拉验证 + 注释解释口径。

### docx（Word，版本 8.5.0）

能力：标题层级、段落样式、富文本（加粗/斜体/下划线/高亮/颜色/删除线/上下标）、表格（合并/表头重复/底纹）、列表（多级编号）、页眉页脚、页码域、目录域（TOC）、脚注、超链接、分页、页面设置、**图片**（ImageRun——docx 库**只接受 data 不接受路径**，必须 `fs.readFileSync` 读 media 文件转 Buffer）。

常用 API：
| 用法 | 说明 |
|------|------|
| `new Document({styles, numbering, footnotes, sections})` | 建文档 |
| `new Paragraph({heading: HeadingLevel.HEADING_1, children:[...]})` | 标题/段落 |
| `new TextRun({text, bold, italics, underline, color, highlight, strike})` | 富文本片段 |
| `new Table({width:{size:100,type:WidthType.PERCENTAGE}, rows:[new TableRow({tableHeader:true, children:[...]})]})` | 表格（表头跨页重复） |
| `TableCell({shading:{type:ShadingType.CLEAR, fill:'0F1B2A'}, children:[...]})` | 单元格底纹 |
| sections[0].headers.default / footers.default | 页眉页脚 |
| `PageNumber.CURRENT` / `PageNumber.TOTAL_PAGES` | 页码域（第 X 页/共 Y 页） |
| `new TableOfContents('目录', {hyperlink:true})` | 目录域（Word 打开问是否更新域 = 正常） |
| `footnotes: {'1':{children:[...]}}` + `new FootnoteReferenceRun(1)` | 脚注 |
| `new ImageRun({data, transformation:{width,height}})` | 插图（data 必须 Buffer，不能路径，见下） |
| `await Packer.toBuffer(doc).then(b => writeFileSync(process.argv[2], b))` | 写出文件 |

设计套路：封面（大标题+版本+日期居中）+ 目录 + 编号章节（1./1.1 层级）+ 正文（标题+段落+要点列表）+ 架构/里程碑表格 + 风险列表 + 页脚页码 + 脚注补充说明。

## 执行步骤

### 步骤一：确认输出类型与用户要求

根据用户需求确定输出格式：

| 用户需求 | 输出格式 | 对应库 |
|----------|----------|--------|
| "报告"、"文档"、"合同"、"文章" | docx | docx |
| "表格"、"Excel"、"数据表"、"报表" | xlsx | exceljs |
| "PPT"、"演示文稿"、"幻灯片" | pptx | pptxgenjs |

同时明确用户的【内容要求】【格式要求】和【风格要求】：
- 内容要求：要包含哪些章节/数据/页面、每部分的内容要点
- 格式要求：页数、每页内容量、是否要图片/表格、数据怎么组织
- **风格要求（非常重要）**：按客户要求的风格来设计——
  - 配色：客户品牌色/公司色、深色系还是浅色系、主色/强调色搭配
  - 风格：商务严谨 / 科技感 / 简洁清爽 / 活泼创意；正式 or 轻松
  - 视觉元素：是否要页眉页脚、页码、logo、装饰色条、卡片布局
  - 客户明确说过风格 → 严格执行；没说过 → 结合行业与用途推断
    （如商务报告用深蓝+白、科技产品用深色+亮青、政府材料用庄重红蓝）
- 如果用户没有明确，结合上下文推断，必要时先询问确认

### 步骤二：编写 JS 脚本（核心步骤）

根据输出类型编写完整脚本。脚本 = 内容 + 布局 + 样式，全部由你决定。

#### 生成 PPT（pptxgenjs）

基本结构：
```
import PptxGenJS from '/app/node_modules/pptxgenjs/dist/pptxgen.es.js';
const pptx = new PptxGenJS();
pptx.defineLayout({ name: 'WIDE', width: 13.33, height: 7.5 });  // 16:9
pptx.layout = 'WIDE';
// 每页：const s = pptx.addSlide();
// 设置背景：s.background = { color: '0F1B2A' };  // 6位hex，无#
// 添加形状：s.addShape('rect', { x, y, w, h, fill: { color } });
// 添加文本：s.addText(text, { x, y, w, h, fontSize, color, bold, align, fontFace });
// 添加图片：s.addImage({ path: '绝对路径', x, y, w, h });
await pptx.writeFile({ fileName: process.argv[2] });
```

坐标/单位规则：
- x/y/w/h 单位是英寸（13.33 × 7.5 的页面，x 范围 0~13.33）
- 颜色是 6 位 hex 不带 `#`（如 `'0F1B2A'`）
- 中文字体建议 `fontFace: '微软雅黑'`
- 多行文本：每行一个数组元素，且**每个元素必须 `options: { breakLine: true }`**，否则多行会被合并成一段
- 图片必须保持比例：读 PNG 的 IHDR（第 16/20 字节）得宽高，`h = w * imgH / imgW`；只给 w 不给 h 会默认高 1.0
- 布局建议：内容页先画页头（色条 + 章节名 + 标题 + 分隔线），再画卡片/列表；设计感来自统一配色和留白

#### 生成 Excel（exceljs）

基本结构：
```
import ExcelJS from '/app/node_modules/exceljs/lib/exceljs.nodejs.js';
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('表名', { views: [{ state: 'frozen', ySplit: 3 }] });
// 合并标题：ws.mergeCells('A1:F1'); 然后给 A1 赋值+样式
// 表头：ws.getRow(3).getCell(i).value / .font / .fill / .alignment / .border
// 数据：ws.getRow(r).getCell(c).value = ...
// 公式：ws.getCell('E4').value = { formula: 'ROUND(D4/C4,4)' };
// 数字格式：cell.numFmt = '0.0%' / '#,##0' / '¥#,##0.00'
// 条件格式：ws.addConditionalFormatting({ ref: 'E4:E11', rules: [...] });
// 数据验证：ws.dataValidations.add('H4:H11', { type: 'list', formulae: ['"达标,未达标"'] });
// 注释：ws.getCell('E4').note = { texts: [{ text: '说明' }] };
// 自动筛选：ws.autoFilter = { from: 'A3', to: 'H11' };
await wb.xlsx.writeFile(process.argv[2]);
```

⚠️ exceljs 已知坑（必须遵守）：
1. **所有 sheet 必须显式设置 pageSetup 的 DPI**：`pageSetup: { horizontalDpi: 96, verticalDpi: 96 }`（worksheet 选项里），否则默认写入溢出值 4294967295，Excel 打开报"内容有问题"
2. **dataValidation 不能用循环逐 cell 赋值**：会生成重叠区间（如 H10:H11 + H4:H11），必须用 `ws.dataValidations.add('H4:H11', {...})` 直接写区域
3. **同一 sheet 不要同时用 dataBar 条件格式和注释**：exceljs 4.4.0 元素顺序 bug 会让 Excel 报"内容有问题"；dataBar 换 colorScale 即可

#### 生成 Word（docx）

基本结构：
```
import { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType } from '/app/node_modules/docx/build/index.mjs';
import { writeFileSync } from 'node:fs';
const doc = new Document({
  styles: { default: { document: { run: { font: '微软雅黑', size: 21 } } } },
  sections: [{
    properties: { page: { margin: { top: 1000, bottom: 1000, left: 1200, right: 1200 } } },
    children: [
      new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: '标题', font: '微软雅黑' })] }),
      new Paragraph({ children: [new TextRun({ text: '正文', font: '微软雅黑' })] }),
      new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [...] }),
    ],
  }],
});
await Packer.toBuffer(doc).then(b => writeFileSync(process.argv[2], b));
```

要点：
- 标题层级：HeadingLevel.HEADING_1/2/3（自动编号可配 numbering）
- 富文本：TextRun 支持 bold / italics / underline / color / highlight / strike
- 表格：TableRow 的 `tableHeader: true` 让表头跨页重复；单元格加 shading 做表头底色
- 页眉页脚：sections[0].headers.default / footers.default；页码用 PageNumber.CURRENT
- 目录：new TableOfContents('目录', { hyperlink: true })（Word 打开会问是否更新域，正常现象）
- 脚注（docx 8.5.0）：Document 选项 `footnotes: { '1': { children: [...] } }`，正文用 `new FootnoteReferenceRun(1)`——注意不是旧版 API
- **插图**：docx 库 ImageRun **只接受 data（Buffer/base64），不接受路径**。脚本里 `fs.readFileSync('/workspace/group/media/xxx.png')` 直接读文件就是 Buffer，无需命令行/base64；Project 模式读 `/workspace/project/<project_id>/xxx.png`：
  ```
  import { ImageRun } from '/app/node_modules/docx/build/index.mjs';
  import { readFileSync } from 'node:fs';
  const img = readFileSync('/workspace/group/media/xxx.png');  // Buffer
  new Paragraph({ children: [ new ImageRun({ data: img, transformation: { width: 300, height: 200 } }) ] })
  ```
  图片必须保持比例：读 PNG 的 IHDR（第 16/20 字节）或 JPEG 的 SOF 段得宽高，`height = width * imgH / imgW`（与 PPTX 坑3 同一方法）；只给宽不按比例算高会变形

### 步骤三：生成文件名

- 不能包含 `..`、`/`、`\`
- 必须带正确扩展名（.docx / .xlsx / .pptx）
- 名称要有意义（如 `销售报告_2026.docx`）
- 用户没给就自动生成：`文档_YYYYMMDD_HHMMSS.docx` / `表格_...xlsx` / `演示文稿_...pptx`

### 步骤四：调用 write_office

```
参数：{
  "filename": "文件名.docx",
  "script": "完整 JS 脚本字符串",
  "project_id": "可选；当前 Project 的 id（不传=私有 media）"
}
```

脚本里所有资源（图片等）必须用绝对路径；输出写入 `process.argv[2]`。

### 步骤五：检查（必须执行，不可跳过）

⚠️ **这是硬性步骤——生成后必须检查，确认无误才能发送给用户。**

#### 5.1 执行结果检查

- write_office 返回 `success: true` → 脚本已存档（scriptPath），继续 5.2
- write_office 返回 `success: false` → 读 `error` 定位问题，用 read_file 读
  `scriptPath`（脚本已存档在 .officescript/）核对，**修改脚本重新调用**，直到成功；无法解决则告知用户

#### 5.2 结构检查（对照工具返回的 structure）

根据返回的 `structure` 字段核对是否符合用户要求：

| 格式 | 检查项 | 典型问题 |
|------|--------|----------|
| pptx | `pages` 页数是否等于用户要求；`shapesPerPage` 每页是否合理（内容页不应为空）；`imagesPerPage` / `mediaFiles` 图片是否都嵌进去了 | 页数不对、某页形状数为 0（空页）、图片没嵌入 |
| xlsx | `sheets` / `sheetNames` 表是否齐全；`rowsPerSheet` 行数是否含全部数据；`formulas` 公式是否生成；`mergeCells` 合并是否生效 | 缺 sheet、数据行数不够、公式缺失 |
| docx | `headings` 章节层级是否齐全；`tables` 表格数；`hasToc` 目录；`footnotes` 脚注 | 章节缺失、表格没生成 |

#### 5.3 内容检查（调 parse_office 读回核对）

调用 `parse_office` 解析生成的文件（返回脱敏文本；Project 模式传同一个 `project_id`），核对：
- 标题、章节、关键数据是否与用户要求一致
- 有没有漏掉用户明确要求的内容
- 有没有明显错误（数字、名称、单位）

⚠️ 内容不一致 → 修改脚本重新生成，重复步骤四~五。⚠️

### 步骤六：发送文件给用户

检查全部通过后，调用 send_media 发送文件：

```
{
  "msgType": "file",
  "items": [{ "content": "文件名.docx", "text": "文件已生成" }],
  "project_id": "可选；文件在 Project 里时传同一个 project_id"
}
```

同时简要说明：文件类型、包含的主要内容、检查结果（如"共 20 页，含 6 张截图"）。

### 步骤七：处理错误

如果 write_office 返回 error（脚本已存档在 .officescript/，未被删除），按顺序排查：
1. 看 error 里的堆栈/提示（脚本语法、import 失败、库 API 用错）
2. 用 read_file 读 `scriptPath`（已存档的脚本）定位问题行
3. 常见错误：缺 import、颜色带 #、坐标超页面、API 参数名写错、输出没写 process.argv[2]、库版本 API 差异
4. 修改后重新调用 write_office（同名 filename 会覆盖重生成），直到成功

## 注意事项

1. 脚本是唯一真相源：内容、布局、样式全在脚本里，不要依赖任何"模板"
2. 脚本必须是 ESM（有 import），输出必须写 process.argv[2]
3. **风格必须按客户要求**：配色、深浅、正式度、品牌色，客户说过就严格执行
4. 颜色一律 6 位 hex 不带 #；坐标单位是英寸（PPT）
5. 多行文本 breakLine 放元素 options 里；图片要手动算比例
6. exceljs：所有 sheet 设 DPI 96；dataValidation 用区域键；同 sheet 不要 dataBar+注释
7. docx 脚注用 Document 级 footnotes + FootnoteReferenceRun(id)
8. **脚本生命周期**：脚本永不删除，存档在 .officescript/<文件名>.mjs；同名 filename 覆盖旧脚本；改文件 = 读原脚本微调重跑
9. 生成后【必须】做步骤五的检查（结构 + 内容），通过才发送
10. 检查发现问题 → 改脚本重跑，不要直接发送有问题的文件
11. 用户没有提供数据时，先从上下文或记忆中查找
12. 复杂文档（图片、公式、跨 sheet 引用）都支持，全凭脚本表达能力，放开设计
