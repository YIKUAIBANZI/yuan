# 动作和触发（不用生图）

## 把主人的话翻成动作单
一句话里找四样，没说的用默认：

| 要定的 | 他没说时 |
| --- | --- |
| 什么情况触发 | 点一下 |
| 哪里动 | 整个身子 |
| 动多大、多久 | 先挑最像的现成动作，用它的 |
| 表情换不换 | 有合适的就换，没有就只动身子 |

例：「被戳时晕一下」→ `"晕": { "use": "dizzy" }`，触发 `poke`。「干活的时候一直点头」→ `{ "use": "nod" }`，触发 `state working`。
主人说的和现成的不一样，就在 `use` 上改几条，或从头写。做完把定下的数告诉他，他说「再慢点」「再晕一点」就只改那个数。

## 触发
| 写法 | 意思 |
| --- | --- |
| `always` | 一直在动 |
| `every 2-6s` | 隔 2 到 6 秒随机来一次，别的动作在演时让开 |
| `poke` | 点一下；几个动作都写它就轮着来 |
| `poke x3` | 0.9 秒内一下接一下，连点三下 |
| `hover` | 鼠标移上去 |
| `state 名字` | 程序说现在是这个状态，状态不变就一直循环 |
| `manual` | 程序直接叫它；不写触发就是这个 |

动图没法点，每个动作各出一张，演的是触发以后的样子。

## 现成动作
`breathe` 呼吸 · `sway` 边呼吸边晃 · `blink` 眨眼 · `wink` 单眼眨 · `nod` 点头 · `shake` 摇头 · `tilt` 歪头 · `jump` 跳 · `poke` 被戳扁再弹回 · `dizzy` 晕 · `tremble` 发抖 · `talk` 说话

`wink` 会换到 `wink` 这张脸，`dizzy` 会换到 `dizzy`；画里没有就只动身子。

## 自己写
```json
"害羞": { "ms": 900, "face": "shy", "label": "害羞",
  "move": { "body.turn": [[0, 0], [200, -6], [700, -6], [900, 0]], "body.x": { "wave": 1, "times": 5 } } }
```
- `ms` 演一遍多久；`face` 换哪张脸；`label` 预览按钮和文件名上的字。
- `move` 的键是「部件.怎么动」：`x` `y` 挪（画面短边的百分之几，往右往下是正），`turn` 转（度，顺时针是正），`sx` `sy` 缩放、`opacity` 透明、`open` 眼睛嘴巴张开（1 是原样，嘴是 0 到 1），`bend` 上身弯，`breath` 胸口起伏。
- 值有三种：`[[毫秒, 值], …]` 按时间走，中间自动缓着；`{ "wave": 幅度, "times": 几个来回 }` 来回晃，头尾自动收住；`{ "spin": 圈数 }` 一直转。
- 按时间走的，第一个和最后一个写成原样的值（位移 0、缩放 1），收尾才不会跳。

## 手感
- 整个身子：位移 1–3，转 2–6 度。跳可以到 6–8。常驻的动作要小到几乎看不出，不然看久了烦。
- 起得快、收得慢。先往反方向缩一下再动，更像活的。
- 要让人看清的表情，停住的时间占一半以上。眨眼整个不超过 0.25 秒。
- 压扁时另一边要撑开：`sy` 0.92 配 `sx` 1.05。
- 一个动作只让一处最显眼，别处跟着一点点。

## 放进网页
```html
<div id="avatar" style="width:160px"></div>
<script type="module">
import { mount } from './player.js';
const motion = await (await fetch('./motion.json')).json();
if (motion.svg) motion.svg = await (await fetch(motion.svg)).text();
const avatar = await mount(document.getElementById('avatar'), motion);
avatar.setState('working');   // 对应 state working
avatar.play('晕');            // 直接演一次
</script>
```
系统开了「减弱动态效果」时，常驻和自己冒出来的动作会停，点它仍会动。图片类的一页最多放十来个，再多浏览器会停掉前面的；SVG 类不限。

## 出图选项
`motion.json` 最外层可以写：`background` 底色（默认白），`size` 动图长边像素（默认 480），`pad` 图片四周留白的百分比（默认 10）。
要透明底就 `build … --clear`，出的是会动的 png，颜色全但文件大，有的聊天软件只显示第一帧。
