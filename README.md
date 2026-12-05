# 冬季滑雪团课履约台

教务可以安排滑雪团课、查看实际可用名额并为学员留位。教练按冻结的大纲记录当班实际授课，财务核对现金或课包扣除。模型中的人员、场地、价格和业务规则属于合成案例，服务仅管理课程承诺及现场记录。

## 运行

需要 Node.js 22.16 或更新版本。依赖安装完成后执行：

```sh
npm run build
npm test
npm run demo
npm start
```

演示通过本机 HTTP 从开班一直办理到部分授课结课和归还课时，并额外演示一节网络中断后由教练、助教分别补报的课次。服务监听 `127.0.0.1`，默认端口 3000。环境变量 `PORT` 和 `DESK_FILE` 指定端口和 SQLite 文件。此工作台的岗位来自可信本机业务客户端，操作请求带 `X-Desk-Actor` 与 `X-Desk-Role`（`office`、`coach`、`assistant`、`finance`）。写入请求需使用 `Content-Type: application/json` 与 `Idempotency-Key`。同一员工、岗位和请求编号重发原请求时可以取回原回执。不同请求内容须使用新编号。

业务时间统一传 Unix 分钟整数；年龄用北京时间开课日期判定。课程、课包、账段和时段采用开始包含、结束不含的区间，要求覆盖整段时，结束点可以相等。金额使用整数分，课包用整数最小课时单位。权重使用 0–10000，现金或课时收费最终按一次四舍五入。正常教学记录仅允许末项是部分履约，结课时保存真实授课依据及费用。预约暂留到期、取消和全班关闭会适时释放预留；已生成费用及旧收付凭据可以继续回查。

## 教务

- 用 `POST /venues`、`POST /coaches` 与 `POST /products` 登记场地、教练和课型。教练有 `endorsements`、最高可教等级 `highest` 与 `availability`。课型用 `stageLabels`、`stageWeights`、`seatMaximum`、`perCoach`、`cashPrice`、`packUnits`、`lateMinutes`、`lateBps`、`noShowBps`、`holdMinutes` 定义人数和履约规则。板种为 `ski` 或 `board`。等级是 `first`、`foundation`、`turns`、`independent`。
- `GET /lessons/planning` 根据场地、课型、起止时间、课长和人数试算一名教练能承担的窗口。 `POST /lessons` 按 `venue`、`product`、`start`、`end`、`coaches` 和 `seatCount` 开班。可选 `productVersion` 使用已发布的指定版本。 `GET /lessons/:id/roster` 查名册、余量和版本。
- `POST /learners` 登记姓名与 `birth`（YYYY-MM-DD）。 `POST /learners/:id/consents` 登记监护人编号、从何时生效及到何时结束，`revoke-consent` 撤回指定授权。教练可在 `POST /learners/:id/assessments` 提交本人有资质的评定。
- `GET /lessons/options` 可按学员、时段和可选课包查询可报名课程及阻塞。现场用 `POST /bookings` 暂留一席，可填 `pack`。确认操作 `POST /bookings/:id/confirm` 需要当前预留版本 `expected`。该字段在换排班、退出、缩班、开课及出勤更正中也用来防止覆盖已有操作。
- `POST /lessons/:id/capacity` 调整名额时可提交明确要释放的暂留编号；正在授课的班不能直接取消。 `GET /learners/:id/itinerary` 查本人的预约、交付结果与课时余额。

## 教学与收款

- 到开课时间后由该班授权教练调用 `POST /field/lessons/:id/open` 冻结已确认名册。 `POST /field/bookings/:id/checkin` 确认现场资格。 `stages` 接受阶段（从 0 开始）、完成量、时间和备注。 `correct-stage` 可更正本人登记的末项阶段。 `resolve` 按实际情况写入 `taught`、`interrupted`、`excused`、`absent`。
- 班次结束后调用 `POST /field/lessons/:id/close`。所有已确认学员必须有出勤结论；结账失败会撤销该次操作中的所有账单。 `GET /lessons/:id/brief` 可看到尚缺哪一项资料。

## 断线补报与多来源事实

网络中断时，当班教练与侧面观察的助教可在课后分别补报，办理方式与在线授课同源、互相兼容。每条记录同时留存事实发生时间 `occurredAt` 与实际提交时间 `submittedAt`、提交人及其岗位。

- `POST /field/lessons/:id/duties` 登记某员工在课次中的职责区间（`lead` 当班教练或 `assistant` 助教），`learners` 为空表示负责全班。 `POST /field/lessons/:id/handovers` 办理中途交接，按交接时刻切分前后实际负责关系。角色与负责学员范围一律按事实发生时的职责区间核对，不按提交时的岗位现状。
- 课次结束后仍未在线开课时，由教务或当班教练调用 `POST /field/lessons/:id/backfill-open` 补办开课并冻结名册与负责基线。
- `POST /field/reports` 接收现场事实，`kind` 为 `attendance`（出勤）、`teaching`（教练授课主证）或 `observation`（助教观察侧证）。助教只能在其观察职责覆盖的区间和学员范围内提交。
- 同一学员同一阶段的多来源记录归并为一个阶段事实（`observed` 仅观察、`adopted` 已采纳、`disputed` 争议、`confirmed`/`rejected` 经核定）。教练授课与助教观察指向同一次练习时只保留一个计费事实，多一个见证不重复扣费。两份材料对完成量有分歧时挂起争议，由教务或当班教练经 `POST /field/bookings/:id/facts/:stage/settle` 确认适用的一段或驳回。
- 与争议部分没有先修关系、已能证明完整的连续训练，可经 `POST /field/bookings/:id/register` 先登记并按承认比例出一张账单；先修链在第一个未承认阶段处截断。
- 已出账或已结课后到达的补报不再改写计费：涉及先前无材料的学员记 `extra_subject`，与已承认教学冲突记 `post_billing_conflict`，对同一练习的一致旁证记 `jointly_corroborated`，整堂课不会重复收费。
- `GET /lessons/:id/reports` 查一课之内出勤、观察、授课记录各自的发生时间、提交人与归并事实；`GET /lessons/:id/coverage` 供教务查每个学员的承认比例、争议阶段与接续后的可教阶段；`GET /lessons/:id/settlement` 供财务追查已承认教学、阻塞剩余部分出账的争议和全部差异。
- 财务用 `POST /packs` 登记个人课包。用 `POST /payments` 按账单收款，`POST /credits` 根据原付款登记退款。已封存账段不能补写旧业务时间。预览及关账由 `GET /periods/preview` 与 `POST /periods` 提供。关账输入包括起止时间和当前预览的应收、实收、退款、课时与跨段实收。
- `GET /invoices/:id/explain` 展开冻结价格、计算依据、阶段结果和实收记录。 `GET /finance/reconcile` 核查凭据、课包和闭班有无不一致。 `GET /periods/:id` 查当时归入账段的票据。 `GET /audit` 可按 `subject`、`after`、`limit` 查操作索引。

源码按课型资格与排班、学位和课包、现场授课与断线补报、财务凭据与本地接入组织。SQLite 事务在同一提交中保存业务状态和原请求回执。测试包括并发预约、授权撤回、部分履约、迟到退款、多来源补报与争议核定、职责交接和差异不重复收费，以及服务重开后按原请求取回回执。
