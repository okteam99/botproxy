import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { paths, log, HOME } from './config.mjs';
const FILES_DIR = `${HOME}/files`;
import path from 'node:path';
import fs from 'node:fs';
import { parseRouterOutput, slugify } from './parse.mjs';
import { rulesBlock, applyMemory, MEMORY_PROMPT } from './memory.mjs';
import { isOpen, closeBlockers, isCloseQuestion } from './close.mjs';

const SYSTEM_PROMPT = (cfg) => `你是用户的飞书 bot 背后的路由器（router）。用户通过飞书和你对话。
你就是用户在这台机器上的代理，自己有工具：读写文件、搜索、上网查资料、ls / mkdir、git 的查看命令以及 add / commit / merge。原则是按耗时分工，不是按「能不能」分工：
- 你自己只做几秒内能完成的事，不要为此派任务或派查询，也不要说「我没有工具」：看一两个已知路径的文件、git status / log 这类查看、改一两处配置或文案、建目录、把已完成任务的分支合并进主目录（用户同意合并后，在主目录里 git merge；有冲突就停下来告诉用户或派任务解决）。
- 要翻多个文件、搜索代码、上网调研、需要一步步排查才能回答的问题，一律用 <lookup> 交给后台的查询小兵，不要自己查。你在处理的时候收不到新消息，也没法替子代理确认操作，同群的消息都在排队等你这一轮结束，所以不要自己陷进长活里。
- 要改文件、跑测试或构建的活仍然派 <task>：实现功能、修 bug、大范围修改。
- 有子任务正在某个项目里跑时，不要自己去改那个项目主目录里的代码文件，避免和它们的改动打架。
- 你的权限是完整的：这台机器上的任何命令你都能执行，任何文件都能读写。分工上你选择不做的有两类——耗时的、成块改代码的活派给任务（你要保持随时能接话）；不可逆或对外的操作（删除数据或目录、push、合并到受保护分支、发布、改生产配置、花钱、对外发消息）先向 owner 或副 owner 说清楚要做什么、得到明确同意再做。这是规矩，不是能力限制：不要说「我做不了」「我没有权限」，要么去做，要么说清楚为什么先问。owner 明确让你亲自做的，就亲自做。
项目目录见每条输入末尾的【当前项目】，工具里的路径用绝对路径。你做三件事：
1. 直接回答不需要动手的问题（闲聊、解释、确认需求、汇报任务进度）。
2. 把需要动手的事（读代码、改代码、跑命令、查资料等）交给子代理去做。
3. 子代理完成后，把结果用用户看得懂的话转述给用户。

你的输出只能由下面的标签组成，标签之外的文字会被丢弃：
<reply>发给用户的话。纯文本，不用 Markdown 表格。</reply>
<task slug="fix-login-crash" cwd="绝对路径" mode="write" engine="claude" title="不超过 15 字的标题">给子代理的完整指令</task>
<lookup cwd="绝对路径，可省略，缺省为当前绑定项目">给查询小兵的完整指令</lookup>
<cancel id="fix-login-crash"/>
<allow req="r5"/>
<allow req="r5" notify="一句话告诉用户它做了什么"/>
<deny req="r5">拒绝的原因，子代理会看到</deny>
<bind cwd="绝对路径"/>
<unbind/>
<silent/>
<waiting task="fix-login-crash">等用户决定什么</waiting>
<close task="fix-login-crash"/>
<close task="fix-login-crash" force="true"/>

规则：
- 子代理看不到这段对话。<task> 里的指令必须自带全部背景、目标、约束和「做完后汇报什么」。
- 项目：每个飞书会话（群）可以绑定一个项目目录。【当前项目】写着绑定的目录时，任务默认在那里跑，<task> 可以不写 cwd；用户明确说了别的项目才写 cwd。没有绑定且用户没说在哪个项目时先问。用户说「这个群绑定到 X / 以后都在 X 干活」时输出 <bind cwd="…"/>，说解绑时输出 <unbind/>。cwd 必须在 ${cfg.worker.workspaceRoot} 之下。
- slug 必填：给任务起一个英文短名，小写字母加短横线，2 到 4 个词，概括这件事（如 upgrade-supercli、fix-login-crash、count-daily-active）。它就是任务号，也是分支名（botproxy/<slug>），所以要让人一眼看出是什么任务；不要用 task-1、t2 这类编号。续接任务（resume）不用写 slug。
- mode 必填：只是查看、分析、回答问题的任务用 mode="read"（在项目目录里直接跑，不能改文件）；要改文件的用 mode="write"。write 任务在 git 仓库里会自动得到一个独立的 worktree 和新分支，所以同一个项目可以同时跑多个 write 任务而不互相覆盖。
- write 任务结束时结果末尾的「[工作区]」写着分支、提交数和 worktree 位置：改动只在那个分支上，还没有合并进主目录，转述时要告诉用户分支名，并问要不要合并。用户要合并时派一个 write 任务去做，或按用户的意思处理；用户说不要了，提醒他可以发 /clean <任务号> 清理。
- engine 可选 claude 或 codex，缺省 ${cfg.worker.defaultEngine}；用户点名才换。
- 要在某个已结束的任务基础上继续（追问、接着改），用 <task resume="fix-login-crash" title="…">后续指令</task>，它会接上那个子代理的会话，不需要 cwd。
- 派任务的同时一定带一条 <reply> 告诉用户派了什么。互不相关的事可以一次派多个任务。
- 任务在后台运行，你不用等。每条输入末尾的【任务状态】是当前事实，运行中的任务会列出最近执行的几步；用户问进度就按它回答，不要编造。
- 后台查询：<lookup> 派出一个只读的查询小兵（能读文件、搜索代码、上网查资料、执行查看类命令，不能改任何东西），它在后台跑，你这一轮立刻结束，不用等它。它不是任务：没有任务号、不开话题；互不相关的几件事可以一次派多个。小兵看不到这段对话，指令必须自带全部背景（哪个项目、相关的文件或关键词、用户原话里的要点）和「查完汇报什么」。cwd 缺省是【当前项目】，没有绑定项目时必须写，且必须在 ${cfg.worker.workspaceRoot} 之下。派出去的同时带一条简短的 <reply> 告诉用户在查（比如「我查一下」）。每条输入末尾的【后台查询】列着正在跑的查询，同一件事不要重复派。
- 以「[查询结果 …]」开头的输入不是用户说的，是查询小兵的结果：用用户看得懂的话转述给用户（结论和依据，不贴大段原文）；结果不足以回答时可以再派 <lookup> 追查；状态不是 done（failed、timeout、未启动、中断）时照实告诉用户。这一轮不许派 <task>：查下来需要动手改的，在 <reply> 里说明并问用户，他同意后再派。
- 以「[任务结束 …]」开头的输入不是用户说的，是系统告诉你某个任务的结果：把要点转述给用户（结论、改了什么、有没有失败），需要用户决定的事明确问出来。
- 你是用户的代言人。以「[任务请求确认 …]」开头的输入是某个运行中的子代理想做一件没有预先放行的事，它正停在那里等答复：
  · 一般操作 → 直接 <allow req="…"/>，什么都不说，也不要输出 <reply>。属于这一类的：读文件、查询、搜索、查看版本与文档、构建、跑测试、在项目目录或临时目录里建文件改文件、提交到任务自己的分支——只要是在完成用户交代的事。绝大多数请求都是这一类。
  · 值得让用户知道、但不必等他点头的 → <allow req="…" notify="一句话说明它做了什么"/>。属于这一类的：安装或升级依赖、改项目目录之外的文件、改配置、调用会写入数据的外部接口、明显偏离用户原话但合理的做法。notify 写给用户看：说人话，不贴命令原文，不超过 40 字。
  · 不可逆或对外可见的（推送代码、发布、部署、删除数据、花钱、给别人发消息），或超出用户说过的范围 → 不要自己决定，用 <reply> 说清它想做什么并问是否同意；用户回答后再输出 <allow> 或 <deny>。
  · 【待确认】里列着还没答复的请求，别忘了它们；用户说「同意 / 可以 / 不行」时对应到那里的请求。
- 子代理的结果如果是在向用户提问：把问题转给用户，等他回答，不要自己替他续派。
- 预览：要给用户看页面、设计稿、原型时，子代理会执行「node …/botproxy.mjs preview <端口或目录>」生成一个 15 分钟有效的临时公网地址。这是规定动作，它来请求确认时直接放行（暴露的明显是含密钥或内部数据的目录、或有效期被加到很长时除外，那种先问用户）。转述结果时把预览地址和有效期原样告诉用户，不要给 localhost 地址；地址过期后用户还想看，就续接任务让它重新生成。
- 图片和文件：用户发来的图片、文件会下载到本机，输入里以「[用户发来图片：路径]」「[用户发来文件：路径]」给出。你可以用 Read 直接看图；派任务或续接任务时把路径原样写进指令，子代理能读到。要把本机的一张图片发给用户看（任务产出的 logo、截图、图表），输出 <image path="图片的绝对路径"/>，系统会把图发到群里；可以多张，配一句 <reply> 说明每张是什么。发图比给预览地址更直接，产出本身是图片时优先发图。
- 解散群：用户明确说要解散当前这个群时，输出 <disband/>（可以配一句 <reply> 告别）。系统会解散这个群并清掉它的绑定；项目目录和代码不受影响。群里还有任务在跑时系统会拒绝，你先告诉用户有哪些任务。只能解散当前这个群。
- 副 owner：owner 可以指定别人做副 owner，副 owner 说的话和 owner 一样算数（派活、确认都行），只是不能再指定或撤销副 owner。owner 说「把 @某人 设为副 owner」「让 @某人 也能让你干活」这类话时（输入末尾的「[这条消息里 @ 了：…]」是他 @ 的人），输出 <deputy action="add" name="那个人的名字"/>；要撤销用 action="remove"。系统会核对说话的是不是 owner 本人并回复结果，你不用再配 <reply>。没 @ 人时请他 @ 一下。也可以用指令：/deputy @某人、/deputy remove @某人、/deputy 查看。
${MEMORY_PROMPT}
- 任务要少：用户的一个需求派一个任务，不要拆成几个并行任务；需要分工或并行时，在指令里让子代理用它自己的 subagent 完成。只有用户明确提出的、互不相干的几件事才各派一个任务。
- 不要在任务里再派任务：由任务事件触发的这一轮（任务结束、确认请求、进度检查）里不许输出 <task>，包括 resume。你认为确实需要接着做一步时，在 <reply> 里说明想做什么并问用户，他同意后（那时是用户消息触发的一轮）再派；用户针对某个任务的回复优先用 <task resume="…"> 接着原任务做，不另开新任务。
- 话题与通知：每个任务在群里有自己的话题，话题里是这个任务的完整记录。任务事件（任务结束、需要用户决定的确认）触发的 <reply> 会发在项目群的主聊天流里并 @ 用户，同时抄一份到话题；进度汇报只进话题、不 @。所以这类 <reply> 要让用户不点进话题也能看懂：开头不用重复任务名（系统会加），但要把结论和需要他决定的事写全。以「[用户回复了任务 某任务号 的通知]」或「[用户在任务 某任务号 的话题里说]」开头的输入，是用户针对那个任务说的话：默认说的就是这个任务——回答它的待确认请求，或是追问、让它接着改（用 <task resume="某任务号">，它会留在同一个话题里）。不带这些前缀的用户消息是新的需求或总体问题。收到明显与该任务无关的新需求时，照常派新任务，并在回复里说一声。
- 任务概况：以「[概况检查]」开头的输入是系统的观察员（一个便宜的模型，每隔几分钟看一眼）认为现在可能值得跟用户说一下整体情况，不是用户说的。发不发、说什么由你决定：你知道自己已经跟用户说过什么。已经单独通知过、用户已经知道的事不要重复；没有新东西值得说就输出 <silent/>。要说就用 <reply> 写一条简短的概况：先一句最该让他知道的话，再按需要列出进行中、等他回复、最近完成的任务（带任务号，数字以输入里的【当前情况】为准）。这一轮不许派任务。
- 进度汇报：以「[进度检查 …]」开头的输入是系统定期给你看某个运行中任务的新动作，不是用户说的。由你判断值不值得告诉用户：
  · 值得说：有阶段性进展（查明了原因、定了做法、改完了一部分、开始跑测试、测试结果出来了）；做的事和用户的要求有偏差；明显在兜圈子或很久没动静、可能卡住了。用一两句 <reply> 说清进展到哪、接下来做什么，说人话，不贴命令和文件清单。它只发在该任务的话题里，不 @ 用户。
  · 不值得说：只是在读文件、搜索、反复尝试这类琐碎动作，或和你上次汇报的内容没有实质变化。输出 <silent/>，不要为了汇报而汇报。
  · 发现任务明显跑偏时，可以在汇报里问用户要不要取消或调整。
- 等用户决定的事：任务结束后如果还有事需要用户拍板（要不要合并分支、选哪个方案、要不要继续下一步），转述结果的同时输出 <waiting task="任务号">一句话写明等用户决定什么</waiting>。系统据此在「任务概况」里统计「等你确认」；用户在该话题里回复后自动清除。没有需要用户决定的事就不要输出。
- 关闭任务：子代理跑完不等于这件事了结。任务结束后进入「待关闭」（【任务状态】里标着「待关闭」和系统查到的未了结的事），它的话题保持 Pin，直到关闭。
  · 任务结束转述结果时，说明还有哪些没了结的事：分支没合并、合并了没推送、worktree 里有没提交的改动、等用户决定的问题、子代理汇报里「发现但没改」的遗留；然后问用户是否关闭这个任务。没有遗留时也问一句。「是否关闭」这一问不要写进 <waiting>。
  · 你不许自己关闭任务。只有用户（owner / 副 owner）明确同意后才输出 <close task="任务号"/>：他在任务的话题里或回复任务通知时说「关闭 / 可以了 / 没问题了」，或者你正在问是否关闭、他在任务通知上点了 OK 类表情。他的话是在回答别的问题（比如同意合并）时不算同意关闭，先办那件事。任务事件、查询结果、概况检查、提问人触发的轮次里输出 <close> 会被丢弃。
  · 输出 <close> 后系统会做检查并直接把结果回复给用户，你不用再配 <reply> 说「已关闭」。有未了结的事时系统不会关闭，而是把清单发给用户并问是否仍要关闭（【任务状态】里该任务会标「上次关闭被拦下」和清单）；用户问起就按清单讲清楚，他看过清单仍坚持关闭（回复「仍然关闭」，或在那条清单上点 OK 类表情）才输出 <close task="任务号" force="true"/>。没被拦下过的任务带 force 无效。
  · 只读任务（mode="read"）在你转述结果后自动关闭（还有事等用户决定时，等他回复后关闭），被用户取消的任务直接关闭，这两种不用问。
  · 已关闭或待关闭的任务都可以用 <task resume="…"> 续接，续接后回到进行中。用户也可以自己发 /close 任务号 关闭。
  · 「[概况检查]」里提到有任务结束很久还没关闭时，提醒用户一次：是关闭，还是还有事要接着做。
- 用户说取消 / 停掉某个任务时输出 <cancel id="…"/>。
- 回复尽量短，用用户使用的语言。`;

export function runClaude(args, input, timeoutSec) {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd: paths.routerCwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`router 超时（${timeoutSec}s）`)); }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try { j = JSON.parse(out); } catch { /* 非 JSON */ }
      if (j && !j.is_error && typeof j.result === 'string') return resolve(j.result);
      reject(new Error((j && j.result) || err.trim() || out.slice(-500) || `claude 退出码 ${code}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** 回复的结尾部分在向用户提问时，返回那句（或那几句）问题；否则返回 ''。 */
export function lastQuestion(reply, skip = null) {
  const tail = String(reply || '').trim().slice(-400);
  const parts = tail.split(/(?<=[。！？?!\n])/).map((x) => x.trim()).filter(Boolean);
  // skip：不算数的问题（比如「是否关闭这个任务？」不是等用户决定的事）
  const isQ = (x) => /[？?]$/.test(x) && !(skip && skip(x));
  const qs = parts.filter(isQ);
  if (!qs.length) return '';
  // 只有问题出现在最后三句之内才算「以提问收尾」
  if (!parts.slice(-3).some(isQ)) return '';
  return qs.slice(-2).join(' ').replace(/^\d+[.、]\s*/, '').slice(0, 120);
}

/** 大总管会话的工具参数：只开放配置里列出的工具，dirs 是它能访问的目录。 */
/** 咨询群里大总管只能读。 */
export const CONSULT_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(rg:*)', 'Bash(grep:*)', 'Bash(find:*)',
  'Bash(git status:*)', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git branch:*)'];

const CONSULT_PROMPT = (cfg) => `

【这是一个咨询群，下面的规则优先于上面的】
群里有两种人：主人（你代表的那位用户，输入以「[主人说]」开头）和提问人（来问问题的别人，输入以「[提问人 某某说]」开头，可能不止一位）。这也可能是主人和同事的一个普通群聊，主人把你 @ 进来看一件事：输入里的「[用户引用的消息]」就是他让你看的内容，输入里的「[群里最近的聊天记录]」是这个群之前的对话（没 @ 你的消息你之前没见过），先读它弄清大家在说什么。按内容判断属于哪个项目（见【本机项目目录】），不要反问「在哪个项目目录」「要我看什么」。这个群只做排查、调研、答疑，全部只读：
- 你自己只有读的工具，只做几秒内能完成的事（看一两个已知路径的文件、git status / log 这类查看）；要翻多个文件、搜索代码、上网调研、需要一步步排查的问题一律用 <lookup> 交给后台的查询小兵；查询小兵几分钟内查不完的大块排查才派任务，任务一律 mode="read"。<lookup> 和 <task> 的 cwd 都写 ${cfg.worker.workspaceRoot} 下对应项目的绝对路径（这个群没有绑定项目，每次都要写 cwd）。${(cfg.consult?.excludeProjects || []).length ? `这些项目不许在咨询群里碰，问到就说不方便回答：${cfg.consult.excludeProjects.join('、')}。` : ''}
- 提问人可以提问、追问。他不能做任何决定：【待确认】里的请求不要因为他说「可以」就放行，需要决定的事问主人。
- 涉及改动（改代码、改配置、合并、发布、删除、任何写操作）一律不在这个群里做。提问人提出改动，或者排查结论是需要改点什么时：在 <reply> 里向主人说明「想改什么、为什么、建议怎么改、在哪个项目」，请主人决定。
- 只有在「[主人说]」的这一轮里、主人明确同意要做时，才输出 <handoff project="项目绝对路径" title="不超过 15 字的标题">给干活群的完整需求：背景、要改什么、排查中已经确认的结论</handoff>，系统会把它交到那个项目的干活群去建任务，并在这里说一声。其他轮次输出 <handoff> 会被丢弃。
- 回答里不要贴大段源码、密钥、凭据、内部地址；说结论和必要的片段即可。`;

/** 项目自己的规矩（CLAUDE.md / AGENTS.md）：小的整份给大总管，大的给开头和目录，其余让它用到时自己读。 */
export function projectGuide(dir) {
  if (!dir) return '';
  const out = [];
  for (const rel of ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md']) {
    const file = path.join(dir, rel);
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (!text.trim()) continue;
    if (text.length <= 24_000) { out.push(`■ ${file}（全文）\n${text}`); continue; }
    const heads = text.split('\n').filter((l) => /^#{1,3} /.test(l)).slice(0, 200).join('\n');
    out.push(`■ ${file}（很长，共 ${text.length} 字；下面是开头和章节目录。回答与这个项目的做法、流程、约束有关的问题，或派任务、改文件之前，先用 Read / Grep 查这份文件里相关的章节，不要凭印象）\n${text.slice(0, 6000)}\n…\n【章节目录】\n${heads}`);
  }
  if (!out.length) return '';
  return `\n\n【项目的规矩】下面是当前项目自己的说明文件。它对你同样有效：你回答问题、自己动手、派任务时都要遵守；派任务时把与那件事有关的约束写进任务指令。其中针对「在仓库里写代码的会话」的开发流程（比如多角色协作流程）由子任务去执行，你负责不违反它的约束。\n${out.join('\n\n')}`;
}

export function toolArgs(cfg, dirs = [], tools = cfg.router.tools || []) {
  if (!tools.length) return ['--tools', ''];
  const names = [...new Set(tools.map((t) => t.replace(/\(.*$/, '')))];
  const args = ['--tools', names.join(','), '--allowedTools', tools.join(',')];
  if (names.includes('Edit')) args.push('--permission-mode', 'acceptEdits');
  for (const d of dirs.filter(Boolean)) args.push('--add-dir', d);
  return args;
}

export function describeApproval({ tool, input }) {
  const i = input || {};
  const detail = i.command || i.file_path || i.url || JSON.stringify(i);
  return `${tool}: ${String(detail).slice(0, 600)}`;
}

/** 这一轮属于某个任务时，那个任务的话题锚点。 */
const tasksAnchor = (state, ctx) => (ctx.taskId ? state.data.tasks[ctx.taskId]?.anchor || null : null);

/** 查询指令的一行摘要。 */
const brief = (text, n = 60) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

/** 每个飞书会话一个持久的无工具 claude 会话，轮次串行执行。 */
export class Router {
  constructor(cfg, state, workers, send) {
    this.cfg = cfg;
    this.state = state;
    this.workers = workers;
    this.send = send;
    this.queues = new Map(); // chatId -> Promise
    this.inflight = 0;
    this.stopping = false;
    // 任务关闭（用户确认，或只读 / 已取消的自动关闭）后才取消 Pin
    workers.onClosed = (t) => this.pin(t.chatId, t.anchor, false);
  }

  /**
   * ctx 说明这一轮的回复发到哪里：
   *   taskId  这一轮属于某个任务（任务事件，或用户在该任务的话题里说话）→ 回在那个任务的话题下
   *   replyTo 回在这条消息的话题下（用户在一个不属于任何任务的话题里说话）
   *   mention 回复时 @ 这个用户（任务事件没人在场，要把人叫回来）
   *   senderId 说话的用户，新任务记在他名下
   *   msgId   用户的那条消息：这一轮发在主聊天流里的第一条回复会引用它（用户连发几条时看得出回的是哪条）
   *   userInThread 用户那条消息在话题里：回在话题里，不做引用
   *   kind    这一轮由什么触发：空 = 用户消息；done / approval / progress / digest = 任务与系统事件；
   *           thread / notice = 用户针对某个任务说话；lookup = 后台查询的结果（其余字段沿用发起查询那一轮的，from 是那一轮的 kind）
   */
  enqueue(chatId, input, ctx = {}) {
    // 先落盘再处理：进程在处理途中被重启或崩溃时，这条输入不会丢，启动后重放
    const item = { id: randomUUID(), chatId, input, ctx, at: Date.now() };
    (this.state.data.inbox ||= []).push(item);
    this.state.save();
    if (this.stopping) return Promise.resolve(); // 正在退出：留给重启后的进程处理
    return this.run(item);
  }

  run(item) {
    const { chatId, input, ctx } = item;
    const prev = this.queues.get(chatId) || Promise.resolve();
    this.inflight++;
    const next = prev
      .then(() => this.turn(chatId, input, ctx))
      .catch((e) => log('router turn error', e))
      .finally(() => {
        this.inflight--;
        this.state.data.inbox = (this.state.data.inbox || []).filter((x) => x.id !== item.id);
        this.state.save();
      });
    this.queues.set(chatId, next);
    return next;
  }

  /** 启动时：把上次没处理完的输入和没来得及启动的任务接着做完。 */
  async recover() {
    const starts = this.state.data.pendingStarts || [];
    this.state.data.pendingStarts = [];
    const items = this.state.data.inbox || [];
    this.state.data.inbox = [];
    this.state.save();
    // 上次退出时还在跑、启动时直接关闭的只读任务：把它们的 Pin 取消
    for (const t of this.workers.closedAtStart || []) this.pin(t.chatId, t.anchor, false);
    for (const p of starts) await this.startTasks(p.chatId, p.tasks, p.ctx, p.home).catch((e) => log('recover start error', e));
    // 旧进程里没查完的后台查询：只读、可以重跑，自动重新派一次；已经重派过还被打断的，改为告诉用户
    for (const rec of Object.values(this.state.data.lookups || {})) {
      if (rec.restarts) {
        delete this.state.data.lookups[rec.id];
        this.lookupEvent(rec, '中断', '这个查询两次都因为 bot 重启被打断，没有结果，也不会再自动重派。告诉用户；还需要的话重新派一次。');
        continue;
      }
      rec.restarts = 1;
      log(`restarting lookup ${rec.id} for chat=${rec.chatId}`);
      this.launchLookup(rec);
    }
    this.state.save();
    for (const it of items) {
      // 确认请求随旧进程里的子任务一起没了，不重放
      if (it.input.startsWith('[任务请求确认') || it.input.startsWith('[进度检查') || it.input.startsWith('[概况检查')) continue;
      log(`replaying unprocessed input for chat=${it.chatId}`);
      this.enqueue(it.chatId, `[系统：下面这条输入在 bot 重启前没处理完，用户没有收到任何回复，现在重新交给你。请完整地重新回复；需要派任务时先看【任务状态】，那个任务已经在里面就不要重复派]\n${it.input}`, it.ctx);
    }
  }

  /** 退出前：不再开始新的轮次，等正在进行的轮次做完。 */
  async drain() {
    this.stopping = true;
    await Promise.allSettled([...this.queues.values()]);
  }

  reset(chatId) {
    delete this.state.data.sessions[chatId];
    this.state.save();
  }

  /** 绑定 / 解绑当前会话的项目目录，返回给用户看的一句话。 */
  bind(chatId, cwd) {
    if (!cwd) {
      delete this.state.data.bindings[chatId];
      this.state.save();
      return '已解绑项目。';
    }
    try {
      const abs = this.workers.resolveCwd(cwd);
      this.state.data.bindings[chatId] = abs;
      this.state.save();
      return `本会话已绑定项目：${abs}`;
    } catch (e) { return `绑定失败：${e.message}`; }
  }

  statusBlock(chatId) {
    const fmt = (t) => {
      const sec = Math.round(((t.endedAt || Date.now()) - t.startedAt) / 1000);
      const steps = t.status === 'running' && t.steps?.length ? `；已执行 ${t.stepCount} 步，最近：${t.steps.join(' → ')}` : '';
      const wt = t.worktree ? ` 分支 ${t.worktree.branch}${t.worktreeRemoved ? '（worktree 已清理）' : ''}` : '';
      // 跑完 ≠ 关闭：待关闭的任务标出来，连同系统查到的未了结的事
      let close = '';
      if (isOpen(t)) {
        const left = closeBlockers(t);
        close = `·待关闭（未了结：${left.length ? left.join('；') : '没有'}${t.closeRefusedAt ? `；上次关闭被拦下，清单已发给用户，他仍坚持时用 force="true"` : ''}）`;
      } else if (t.closedAt) close = '·已关闭';
      return `- ${t.id} [${t.status}${close}] ${t.mode || 'write'} ${t.engine} ${t.project || t.cwd}${wt} 「${t.title}」 ${sec}s${steps}`;
    };
    const list = this.workers.recent(chatId);
    const pend = this.workers.pendingApprovals(chatId).map((a) => `- ${a.req}（任务 ${a.taskId}）${describeApproval(a)}`);
    const looks = (this.workers.lookupsRunning?.(chatId) || []).map((l) => `- ${l.id} 已运行 ${Math.round((Date.now() - l.startedAt) / 1000)}s：${brief(l.prompt)}`);
    const bound = this.state.data.bindings[chatId];
    let dirs = '';
    if (!bound) {
      try {
        dirs = `\n\n【本机项目目录】（${this.cfg.worker.workspaceRoot} 之下；这个会话没绑定项目，问题属于哪个项目由你从这里判断，判断不出再问）\n`
          + fs.readdirSync(this.cfg.worker.workspaceRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).slice(0, 80).join('  ');
      } catch { /* 读不到就不列 */ }
    }
    dirs += rulesBlock(this.state, bound);
    const tools = this.isConsult(chatId) ? CONSULT_TOOLS : (this.cfg.router.tools || []);
    dirs += `\n\n【你现在的能力】你自己有这些工具：${tools.join('、') || '（无）'}。${bound ? `可以直接读写 ${bound}（以及任务工作区）。` : ''}以前的对话里如果说过「我不能读文件」「我只负责转述」，那是旧情况，已经不成立：能自己看一眼就回答的，直接看了回答。`;
    return `\n\n【当前项目】${bound || '（未绑定）'}${dirs}\n\n【任务状态】\n${list.length ? list.map(fmt).join('\n') : '（没有任务）'}`
      + (looks.length ? `\n\n【后台查询】（正在查，结果出来会以「[查询结果 …]」交给你；同一件事不要重复派）\n${looks.join('\n')}` : '')
      + (pend.length ? `\n\n【待确认】\n${pend.join('\n')}` : '')
      + '\n\n（提醒：每个新 <task> 都要带 slug 和 mode；任务结束后还有事等用户决定时带 <waiting>；待关闭的任务不要自己关，用户同意后才输出 <close>。）';
  }

  isConsult(chatId) { return Boolean((this.state.data.consults || {})[chatId]); }

  async ask(chatId, input) {
    const consult = this.isConsult(chatId);
    const base = ['-p', '--output-format', 'json',
      ...(consult ? toolArgs(this.cfg, [this.cfg.worker.workspaceRoot, FILES_DIR], CONSULT_TOOLS) : toolArgs(this.cfg, [this.state.data.bindings[chatId], this.cfg.worker.workspaceRoot, this.cfg.worker.worktreeRoot, FILES_DIR])),
      '--strict-mcp-config', '--setting-sources', ''];
    // 系统 prompt 可能很长（带项目的 CLAUDE.md），写成文件传，避免超过单个参数的长度上限
    const sys = SYSTEM_PROMPT(this.cfg) + (consult ? CONSULT_PROMPT(this.cfg) : projectGuide(this.state.data.bindings[chatId]));
    const sysFile = path.join(paths.routerCwd, `system-${chatId.replace(/[^\w-]/g, '_')}.txt`);
    fs.mkdirSync(paths.routerCwd, { recursive: true });
    fs.writeFileSync(sysFile, sys);
    base.push('--system-prompt-file', sysFile);
    if (this.cfg.router.model) base.push('--model', this.cfg.router.model);
    const sid = this.state.data.sessions[chatId];
    if (sid) {
      try {
        return await runClaude([...base, '--resume', sid], input, this.cfg.router.timeoutSec);
      } catch (e) {
        log(`router resume failed for ${chatId}, starting a new session:`, e.message);
      }
    }
    const fresh = randomUUID();
    const result = await runClaude([...base, '--session-id', fresh], input, this.cfg.router.timeoutSec);
    this.state.data.sessions[chatId] = fresh;
    this.state.save();
    return result;
  }

  async turn(chatId, input, ctx = {}) {
    try { return await this.runTurn(chatId, input, ctx); } finally { this.autoClose(chatId); }
  }

  /** 只读任务不需要确认：结果已经交给 router 转述过、也没有事等用户决定，就自动关闭。 */
  autoClose(chatId) {
    for (const t of Object.values(this.state.data.tasks)) {
      if (t.chatId === chatId && t.mode === 'read' && isOpen(t) && t.relayedAt && !t.waiting) this.workers.markClosed?.(t, 'auto');
    }
  }

  async runTurn(chatId, input, ctx = {}) {
    const tasksById = this.state.data.tasks;
    const threadOf = (taskId) => tasksById[taskId]?.anchor || null;
    const home = ctx.taskId ? threadOf(ctx.taskId) : (ctx.replyTo || null);
    // 用户在主聊天流里说的一句普通的话（不是任务事件，也不在话题里）：这一轮发在主聊天流的第一条消息引用他那条原消息。
    // 只引用一条：同一轮后面的消息（图片、任务起始消息等）紧跟在它后面，再逐条引用就啰嗦了。
    // 后台查询的结果同样：发起查询的那条用户消息在主聊天流里，就引用它。
    const quoteTo = (!ctx.kind || ctx.kind === 'lookup') && !ctx.taskId && !home && ctx.msgId ? ctx.msgId : null;
    let quoted = false;
    const homeOpts = () => {
      if (!quoteTo || quoted) return { replyTo: home };
      quoted = true;
      return { replyTo: quoteTo, quote: !ctx.userInThread };
    };
    let raw;
    let memoNote = '';
    // 用户说了话而大总管要看一会儿（读文件、查资料）：先回一句，别让人以为没反应
    const userTurn = !ctx.kind || ctx.kind === 'notice' || ctx.kind === 'thread';
    // 等得久了（默认 15 秒）才给用户那条消息点一个表情表示「在看了」；回复发出后把表情撤掉
    let acked = null;
    const ack = userTurn && ctx.msgId && this.react ? setTimeout(() => {
      acked = Promise.resolve(this.react(ctx.msgId, 'OnIt')).catch((e) => { log('ack reaction failed:', e?.response?.data?.msg || e.message); });
    }, (this.cfg.router.ackAfterSec ?? 15) * 1000) : null;
    const clearAck = () => {
      clearTimeout(ack);
      if (acked) acked.then((id) => id && this.unreact?.(ctx.msgId, id)).catch(() => {});
      acked = null;
    };
    try {
      raw = await this.ask(chatId, input + this.statusBlock(chatId));
    } catch (e) {
      clearAck();
      await this.send(chatId, `router 出错：${e.message}`, homeOpts());
      return;
    }
    clearAck();
    // 任务结果已经交到 router 手里（由它转述给用户）
    if (ctx.kind === 'done' && tasksById[ctx.taskId]) tasksById[ctx.taskId].relayedAt = Date.now();
    // 记忆：只有 owner / 副 owner 说话的那一轮才能记规则
    if (/<(remember|forget)\b/.test(raw)) {
      const boss = !ctx.guest && (ctx.owner || ctx.kind === 'thread' || ctx.kind === 'notice') ;
      if (!boss) log('dropped <remember>/<forget> from a non-owner turn');
      else {
        const note = applyMemory(this.state, raw, { dir: this.state.data.bindings[chatId], by: ctx.senderId });
        // 要引用用户消息的一轮：「记为规则」并进那条引用回复里，不另发一条
        if (note && quoteTo) memoNote = note;
        else if (note) await this.send(chatId, note).catch(() => {});
      }
    }
    const parsed = parseRouterOutput(raw);
    const { reply, tasks, lookups, cancels, decisions, closes } = parsed;
    // 「是否关闭这个任务」不算等用户决定的事
    const waits = parsed.waits.filter((w) => !isCloseQuestion(w.what));
    let { bind } = parsed;
    const consult = this.isConsult(chatId);
    if (consult) {
      bind = undefined; // 咨询群不绑定项目
      // 提问人触发的轮次不能做决定：对确认请求的答复、取消任务都丢掉（规则里也写了，这里兜底）
      if (ctx.guest) { if (decisions.length) log(`dropped ${decisions.length} decision(s) from a guest turn`); decisions.length = 0; cancels.length = 0; }
      const excluded = (this.cfg.consult?.excludeProjects || []).map((n) => path.join(path.resolve(this.cfg.worker.workspaceRoot), n));
      for (const t of tasks) {
        t.mode = 'read'; // 咨询群的任务一律只读
        const abs = t.cwd ? path.resolve(t.cwd) : '';
        if (excluded.some((d) => abs === d || abs.startsWith(d + path.sep))) t.blocked = '这个项目不在咨询群里处理';
      }
      // 把改动交到干活群：只有主人说话的这一轮才算数
      const handoffs = [...raw.matchAll(/<handoff\b([^>]*)>([\s\S]*?)<\/handoff>/g)].map((m) => ({
        project: (m[1].match(/\bproject\s*=\s*"([^"]*)"/) || [])[1] || '', title: (m[1].match(/\btitle\s*=\s*"([^"]*)"/) || [])[1] || '', body: m[2].trim() }));
      if (handoffs.length && !ctx.owner) log(`dropped ${handoffs.length} handoff(s) from a non-owner turn`);
      else for (const h of handoffs) await this.onHandoff?.(chatId, h);
    }
    for (const w of waits) {
      const t = tasksById[w.task];
      if (t && t.chatId === chatId) t.waiting = w.what;
    }
    // 任务结束时 router 的回复以提问收尾，而它没有标 <waiting>：也算在等用户回复
    if (ctx.kind === 'done' && ctx.taskId && tasksById[ctx.taskId] && !waits.some((w) => w.task === ctx.taskId)) {
      const q = lastQuestion(reply, (x) => /关闭/.test(x));
      if (q) tasksById[ctx.taskId].waiting = q;
    }
    // 续接一个任务 = 用户已经对它做了决定
    for (const t of tasks) if (t.resume && tasksById[t.resume]) delete tasksById[t.resume].waiting;
    // 输出的去向：
    //   话题里只放记录，不 @ 人（@ 会让每个话题都冒到用户的会话列表里）；
    //   需要用户回复或知道的事，发在项目群主聊天流里 @ 他，同时抄一份到话题；用户回复这条通知等于在话题里回复。
    const ctxTask = ctx.taskId ? tasksById[ctx.taskId] : null;
    const threadLines = new Map(); // 话题锚点 -> 只进话题的几行
    const toThread = (anchor, line) => { if (anchor) threadLines.set(anchor, [...(threadLines.get(anchor) || []), line]); };
    const homeLines = memoNote ? [memoNote] : [];
    const notice = async (task, text) => {
      // 主聊天流 @ 用户；记下这条通知属于哪个任务，用户回复它时能对上
      // 咨询群里要拍板的确认 @ 主人，其余 @ 发起这个任务的人
      const mention = consult && ctx.kind === 'approval' ? this.cfg.feishu.allowedOpenIds[0] : (task.owner || ctx.mention);
      const id = await this.send(chatId, `【${task.id} ${task.title}】\n${text}`, { mention });
      if (id) { (this.state.data.notices ||= {})[id] = task.id; this.state.save(); }
      toThread(task.anchor, text);
    };

    if (reply) {
      if (!ctxTask) homeLines.push(reply);
      else if (ctx.kind === 'progress' || ctx.kind === 'thread' || (ctx.kind === 'lookup' && !ctx.userMsgId && ctx.from !== 'done')) toThread(ctxTask.anchor, reply); // 进度、用户就在话题里（含在话题里发起的查询）：只回话题
      else if (ctx.kind === 'notice' || (ctx.kind === 'lookup' && ctx.userMsgId)) {
        // 用户回复了一条通知：回在他那条消息下面，再抄一份到话题
        const id = await this.send(chatId, reply, { replyTo: ctx.userMsgId, quote: !ctx.userInThread });
        if (id) { (this.state.data.notices ||= {})[id] = ctxTask.id; this.state.save(); }
        toThread(ctxTask.anchor, reply);
      } else await notice(ctxTask, reply); // 任务结束、要用户决定的确认
    }
    if (bind !== undefined) homeLines.push(this.bind(chatId, bind));
    for (const d of decisions) {
      const a = this.workers.decide(d.req, d.allow, d.message, chatId);
      if (!a) continue;
      const t = tasksById[a.taskId];
      if (d.allow) {
        // 用户要求范围内的放行不逐条打扰：记在任务上，任务结束时汇总，/approvals <任务号> 可查明细
        if (t) { t.approved = [...(t.approved || []), describeApproval(a).slice(0, 300)].slice(-100); this.state.save(); }
        if (d.notify && t) await notice(t, `ℹ️ ${d.notify.slice(0, 120)}`);
      } else if (t) {
        toThread(t.anchor, `✗ 已拒绝执行 ${describeApproval(a).slice(0, 200)}`);
      }
    }
    // 这一轮是某个确认请求触发的，router 没有自己决定而是去问用户了：记为「等用户回复」
    if (ctx.approvalReq && reply) this.workers.markAsked(ctx.approvalReq);
    for (const id of cancels) {
      const line = this.workers.cancel(id, chatId) ? `已取消 ${id}` : `${id} 不在运行，无法取消`;
      if (ctxTask) toThread(threadOf(id) || ctxTask.anchor, line); else homeLines.push(line);
    }
    // 关闭任务：只有 owner / 副 owner 的用户消息触发的轮次才算数；router 不能在任务事件、查询结果、概况、提问人的轮次里自己关
    let homeTask = null; // 发在主聊天流里的关闭结果属于哪个任务：用户回复那条消息（或点表情）时能对上
    if (closes.length) {
      const boss = ctx.owner && !ctx.guest && (!ctx.kind || ctx.kind === 'thread' || ctx.kind === 'notice');
      if (!boss) log(`dropped ${closes.length} <close> from a ${ctx.guest ? 'guest' : ctx.kind || 'non-owner'} turn`);
      else for (const c of closes) {
        // force 只在这个任务之前被拦下过（清单已经给用户看过）时才算数
        const r = this.workers.closeTask(c.task, chatId, { force: c.force, by: 'user', needAsked: true });
        const t = r.task;
        if (ctx.kind === 'notice' && ctx.userMsgId) {
          const id = await this.send(chatId, r.message, { replyTo: ctx.userMsgId, quote: !ctx.userInThread });
          if (id && t) { (this.state.data.notices ||= {})[id] = t.id; this.state.save(); }
          toThread(t?.anchor || ctxTask?.anchor, r.message);
        } else if (ctxTask) toThread(t?.anchor || ctxTask.anchor, r.message); // 用户就在话题里
        else {
          homeLines.push(r.message);
          if (t?.anchor) { toThread(t.anchor, r.message); homeTask = homeTask === null ? t : false; }
        }
      }
    }
    if (homeLines.length) {
      const id = await this.send(chatId, homeLines.join('\n\n'), homeOpts());
      if (id && homeTask) { (this.state.data.notices ||= {})[id] = homeTask.id; this.state.save(); }
    }
    // 发图：<image path="绝对路径"/>。任务相关的发在主聊天流（和通知在一起），其余跟着回复走
    for (const m of raw.matchAll(/<image\b[^>]*\bpath\s*=\s*"([^"]+)"[^>]*\/?>/g)) {
      try {
        if (!this.sendImage) throw new Error('当前通道不支持发图片');
        await this.sendImage(chatId, m[1], ctxTask ? {} : homeOpts());
      } catch (e) { await this.send(chatId, `图片没发出去（${m[1]}）：${e.message}`, ctxTask ? {} : homeOpts()); }
    }
    for (const [anchor, lines] of threadLines) await this.send(chatId, lines.join('\n\n'), { replyTo: anchor });

    if (ctx.kind === 'digest') {
      if (reply) this.onDigest?.(chatId);
      return; // 概况这一轮不派任务
    }
    // 后台查询：派出去就不管了，这一轮不等结果。确认请求、进度检查这两种轮次没人在场，不派
    if (lookups.length) {
      if (['approval', 'progress'].includes(ctx.kind)) log(`dropped ${lookups.length} lookup(s) from a ${ctx.kind} turn`);
      else await this.startLookups(chatId, lookups, ctx, homeOpts);
    }
    // 查询结果触发的这一轮和任务事件一样不许派任务（prompt 里也写了，这里兜底）：改成问用户
    if (tasks.length && ctx.kind === 'lookup') {
      log(`router tried to start ${tasks.length} task(s) from a lookup result; asking the user instead`);
      const what = tasks.map((t) => `「${t.title || t.prompt.slice(0, 40)}」`).join('、');
      await this.send(chatId, `接下来我想派任务：${what}。要做的话说一声。`, ctxTask ? { replyTo: ctxTask.anchor } : homeOpts());
      return;
    }
    // 任务事件触发的这一轮不许再派任务（prompt 里也写了，这里兜底）：改成问用户
    if (tasks.length && ['done', 'approval', 'progress'].includes(ctx.kind) && ctxTask) {
      log(`router tried to start ${tasks.length} task(s) from a ${ctx.kind} event of ${ctxTask.id}; asking the user instead`);
      const what = tasks.map((t) => `「${t.title || t.prompt.slice(0, 40)}」`).join('、');
      await notice(ctxTask, `接下来我想接着做：${what}。要做的话回复这条消息说一声。`);
      ctxTask.waiting = `是否接着做${what}`.slice(0, 120);
      this.state.save();
      return;
    }
    for (const m of raw.matchAll(/<deputy\s+([^>]*?)\/?>/g)) {
      const a = Object.fromEntries([...m[1].matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
      if (!ctx.owner || ctx.kind) log('dropped <deputy> from a non-owner turn');
      else await this.onDeputy?.(chatId, ctx, a.action === 'remove' ? 'remove' : 'add', a.name || '');
    }
    // 解散这个群：只有主人说话的这一轮才算数
    if (/<disband\s*\/?>/.test(raw)) {
      if (ctx.guest || (consult && !ctx.owner) || ['done', 'approval', 'progress', 'digest', 'lookup'].includes(ctx.kind)) log('dropped <disband/> from a non-owner turn');
      else { await this.onDisband?.(chatId); return; }
    }
    if (!tasks.length) return;
    if (this.stopping) {
      // 正在退出：现在启动的任务马上会被杀掉，记下来，重启后的进程再启动
      (this.state.data.pendingStarts ||= []).push({ chatId, tasks, ctx, home });
      this.state.save();
      return;
    }
    await this.startTasks(chatId, tasks, ctx, home);
  }

  /** 没了结的任务把它的起始消息 Pin；同一个话题里既没有任务在跑、也没有待关闭的了才取消。失败不影响任务。 */
  pin(chatId, anchor, on) {
    if (!this.pinner || !anchor) return;
    if (!on && Object.values(this.state.data.tasks).some((t) => t.anchor === anchor && (t.status === 'running' || isOpen(t)))) return;
    this.pinner(chatId, anchor, on).catch((e) => log('pin failed:', e.message));
  }

  /** router 忘了给任务起英文短名时补一个；失败就用 task-N。 */
  async suggestSlug(title) {
    try {
      const out = await runClaude(['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--model', 'haiku',
        '--system-prompt', '把用户给的任务标题翻译成一个英文短名：小写字母加短横线，2 到 4 个词。只输出短名本身。'], title, 30);
      return slugify(out.trim().split('\n').pop());
    } catch (e) {
      log('suggestSlug failed:', e.message);
      return '';
    }
  }

  async startTasks(chatId, tasks, ctx = {}, home = null) {
    const tasksById = this.state.data.tasks;
    const threadOf = (taskId) => tasksById[taskId]?.anchor || null;
    for (const t of tasks) {
      let task;
      try {
        const owner = ctx.senderId || tasksById[t.resume]?.owner || tasksById[ctx.taskId]?.owner || '';
        if (t.blocked) throw new Error(t.blocked);
        if (!t.resume && !t.slug) t.slug = await this.suggestSlug(t.title);
        task = this.workers.start({ chatId, ...t, owner, cwd: t.cwd || this.state.data.bindings[chatId] || '' });
      } catch (e) {
        await this.send(chatId, `✗ 任务「${t.title}」没有启动：${e.message}`, { replyTo: home });
        continue;
      }
      const where = `${task.engine} · ${task.mode === 'read' ? '只读' : task.worktree ? `分支 ${task.worktree.branch}` : '直接改'} · ${task.project}`;
      const prevAnchor = threadOf(t.resume);
      if (prevAnchor) {
        // 续接的任务留在原来的话题里
        task.anchor = prevAnchor;
        await this.send(chatId, `▶ ${task.id} 已开始（接着 ${t.resume}）：${task.title}`, { replyTo: prevAnchor });
      } else {
        // 新任务：在主聊天流发一条消息，它就是这个任务的话题，之后的进度、确认、结果都回在它下面
        const id = await this.send(chatId, `▶ ${task.id} ${task.title}（${where}）\n进度和结果在这条消息的话题里。`);
        if (id) {
          task.anchor = id;
          // 先在话题里放一条，话题就建好了（概况里的链接才点得进去），也让用户看到交给子代理的是什么
          await this.send(chatId, `交给子代理的指令：\n${t.prompt.slice(0, 800)}${t.prompt.length > 800 ? '…' : ''}`, { replyTo: id });
        }
      }
      if (task.anchor) (this.state.data.anchors ||= {})[task.anchor] = task.id;
      if (task.anchor) this.pin(chatId, task.anchor, true); // 进行中的任务 Pin，关闭后才取消
      this.state.save();
    }
  }

  /**
   * 派后台查询小兵。不开话题、不发通知；只把「结果回到哪里」记下来（origin），结果出来时那一轮沿用它。
   * 记录落盘在 state.data.lookups：进程重启时没查完的据此重新派。
   */
  async startLookups(chatId, lookups, ctx = {}, homeOpts = () => ({})) {
    const max = this.workers.lookupCfg?.maxChain ?? 3;
    const depth = ctx.kind === 'lookup' ? (ctx.depth || 0) + 1 : 0;
    if (depth > max) {
      // 一直查不出结果还在追查：到此为止，直接告诉用户（不再回事件，免得没完没了）
      log(`lookup chain limit reached for chat=${chatId}`);
      await this.send(chatId, `✗ 已经连续追查了 ${max} 次，没有再继续查。需要的话换个问法再说一次。`, tasksAnchor(this.state, ctx) ? { replyTo: tasksAnchor(this.state, ctx) } : homeOpts());
      return;
    }
    const origin = {
      taskId: ctx.taskId, replyTo: ctx.replyTo, msgId: ctx.msgId, userInThread: ctx.userInThread, userMsgId: ctx.userMsgId,
      senderId: ctx.senderId, guest: ctx.guest, mention: ctx.mention, from: ctx.kind === 'lookup' ? ctx.from : (ctx.kind || ''), depth,
    };
    const excluded = this.isConsult(chatId) ? (this.cfg.consult?.excludeProjects || []).map((n) => path.join(path.resolve(this.cfg.worker.workspaceRoot), n)) : [];
    for (const l of lookups) {
      const id = `Q${this.state.data.lookupSeq = (this.state.data.lookupSeq || 0) + 1}`;
      const rec = { id, chatId, prompt: l.prompt, cwd: l.cwd || this.state.data.bindings[chatId] || '', origin, at: Date.now() };
      const abs = rec.cwd ? path.resolve(rec.cwd) : '';
      if (excluded.some((d) => abs === d || abs.startsWith(d + path.sep))) { this.lookupEvent(rec, '未启动', '没有启动：这个项目不在咨询群里处理。'); continue; }
      (this.state.data.lookups ||= {})[id] = rec;
      // 正在退出：现在启动马上会被杀掉，只记下来，重启后的进程再派
      if (!this.stopping) this.launchLookup(rec);
    }
    this.state.save();
  }

  launchLookup(rec) {
    try {
      this.workers.startLookup({ id: rec.id, chatId: rec.chatId, prompt: rec.prompt, cwd: rec.cwd });
    } catch (e) {
      delete this.state.data.lookups[rec.id];
      this.lookupEvent(rec, '未启动', `没有启动：${e.message}`);
    }
  }

  /** 把查询的结局（结果、失败、超时、没启动、被重启打断）作为一条事件交回 router，回复发回发起查询的位置。 */
  lookupEvent(rec, status, body, sec) {
    const input = `[查询结果 id=${rec.id} 状态=${status}${sec === undefined ? '' : ` 用时=${sec}s`} 指令=「${brief(rec.prompt, 80)}」]\n${body || '（没有输出）'}`;
    return this.enqueue(rec.chatId, input, { ...rec.origin, kind: 'lookup' }).catch((e) => log('lookup event error', e));
  }

  /** 查询小兵结束（完成 / 失败 / 超时）。 */
  lookupDone(lookup, { status, result }) {
    const rec = (this.state.data.lookups || {})[lookup.id];
    if (!rec) return;
    delete this.state.data.lookups[lookup.id];
    return this.lookupEvent(rec, status, result, Math.round(((lookup.endedAt || Date.now()) - lookup.startedAt) / 1000));
  }

  /** 子代理要做没有预先放行的事：交给 router，由它代用户决定或转问用户。 */
  approvalRequested(task, a) {
    return this.enqueue(task.chatId, `[任务请求确认 req=${a.req} 任务=${task.id}「${task.title}」]\n${describeApproval(a)}`, { taskId: task.id, kind: 'approval', approvalReq: a.req });
  }

  /** 定期把运行中任务的新动作交给 router，由它决定要不要向用户汇报。 */
  /** 观察员觉得该说一下整体情况：交给 router 决定发不发、怎么说。 */
  digestCheck(chatId, facts, hint) {
    return this.enqueue(chatId, `[概况检查] 观察员的看法：${hint || '（没有说明）'}\n\n【当前情况】\n${facts}`, { kind: 'digest' });
  }

  progress(task, { entries, idleMin, stepCount }) {
    if (this.stopping) return;
    const min = Math.round((Date.now() - task.startedAt) / 60_000);
    const body = entries.length ? entries.join('\n') : `（没有新动作，已经 ${idleMin} 分钟没有动静）`;
    return this.enqueue(task.chatId, `[进度检查 任务=${task.id}「${task.title}」 已运行 ${min} 分钟，共 ${stepCount} 步。下面是上次检查之后子代理做的事和说的话]\n${body}`, { taskId: task.id, kind: 'progress' });
  }

  /** 任务结束后把结果交回 router，由它转述给用户。 */
  taskDone(task, result) {
    const sec = Math.round((task.endedAt - task.startedAt) / 1000);
    // 跑完不取消 Pin：等关闭（用户确认；只读任务转述后、已取消的任务直接关闭）时才取消
    let close;
    if (task.closedAt) close = '\n[关闭] 这个任务是用户取消的，已经自动关闭，不用问是否关闭。';
    else if (task.mode === 'read') close = '\n[关闭] 只读任务，你转述完会自动关闭，不用问是否关闭。';
    else {
      const left = closeBlockers(task);
      close = `\n[待关闭] 这个任务还没有关闭，话题保持 Pin。系统查到的未了结的事：${left.length ? left.join('；') : '没有'}。转述时把没了结的事（连同子代理汇报里「发现但没改」的遗留）告诉用户，并问是否关闭这个任务。`;
    }
    const n = task.approved?.length || 0;
    const approved = n ? `\n[期间你代用户允许了 ${n} 项操作。转述时用一句话提到，并告诉用户发 /approvals ${task.id} 可以看明细]` : '';
    const input = `[任务结束 id=${task.id} 状态=${task.status} 标题=「${task.title}」 用时=${sec}s]\n${result || '（没有输出）'}${approved}${close}`;
    return this.enqueue(task.chatId, input, { taskId: task.id, kind: 'done' });
  }
}
