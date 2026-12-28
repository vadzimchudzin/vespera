# Telegram control panel

Telegram controls the existing execution engine; it is not a second trading bot.
The desktop remains the place to configure credentials and pair the first administrator.

## Connect

1. Create a bot with Telegram's **@BotFather** and obtain its token.
2. Open **Settings → Telegram** on the intended executor. In Zero Mode these
   settings belong to the connected server.
3. Enter the token in the password field and enable the integration. The app
   checks the bot identity before saving the token; it never returns the saved token.
4. Generate a one-time administrator code and send `/pair CODE` in a private
   conversation with the bot. The code expires after ten minutes and is single-use.
5. Send a test message from Settings. Do not put tokens or pairing codes in Git,
   public chat, screenshots or logs.

The token and access state are stored separately from trading settings, encrypted
with a random local master key. Back up the private Telegram directory together
with its master key. Encryption does not protect against someone who can read
both files or control the host. Storage failures do not fall back to plaintext.

## Access

An unapproved user sees only the access-request flow, never trading data.
The paired root administrator approves or denies requests and can revoke users.
Approved users control the same trading book, not separate accounts. Granting
access therefore grants trading authority. Group conversations are not supported.

Do not assume that an unadvertised bot is private: authentication uses numerical
Telegram identities, not usernames or possession of the bot link.

## Trading

Status, balance, strategy, mode, Start, Stop, New series and a restricted set of
settings use the same execution and risk checks as the desktop. Start enables
automatic strategy execution; individual strategy bets need no approval.
Real-money Start and New series require a short-lived, single-use confirmation.
A repeated Start request while the round, owner and risk settings are unchanged
reuses the same pending confirmation, so pressing Start twice does not cancel
the first button.
Stop is immediate and does not close an open position. An unknown order cannot be
released on trust; New series never cancels a position or resets the daily result.

## Full reset (Полный сброс)

In real-money Auto on the server, the paired root administrator sees a red
**Full reset** button in Menu, Status and pause alerts. The first tap opens a
single-use, 60-second confirmation. A change of owner, position, pending order
or risk settings invalidates it. The ordinary Stop button still never sells.

**Stop and sell** disables entries and auto-resume, withdraws a live entry
and verifies the outcome. It can release an explicitly verified zero fill.
It attempts one FAK sale of the position tracked by Vespera against current
bids, not unrelated holdings in the wallet. Execution price can change and
losses are possible. An unknown result, partial sale, insufficient liquidity
or unfinished settlement leaves the ladder intact. Check the order or the
remaining position before a fresh confirmation. Only a flat, verified book
returns to step one. Daily results and the journal survive. Restart manually.

## Панель на русском

Язык берётся из настроек исполнителя. Начните с **/menu**, а не с **/start**:
в этом боте `/start` — команда запуска торговли. Используйте личный чат.

* **Обновить** (`/status`) запрашивает новый снимок, не запускает торговлю
  и не сверяет ордера. Сравните время снимка (UTC), исполнителя, рынок, режим,
  позицию, шаг серии, потери и результат за день. Навигация обновляет панель
  на месте, не перезаписывая уведомления о сделках, паузах и подтверждениях.
  **Меню** возвращает к стратегии, настройкам и управлению доступом (у администратора).
* **Лестница** (`/ladder`) — текущий шаг и ставка отдельно от плана новой
  серии при одной цене. Отмечены предел ставки, риск с комиссиями и шаги,
  на которых даже выигрыш не перекрывает потери. Это оценка, не заявка.
* **Сделки** (`/trades`) — итог и до пяти последних расчётов выбранного
  счёта (время UTC, направление, ставка → чистый результат). Открытые и
  предварительные сделки в итог не входят.
* **Ждём сигнала / истории** — не остановка. **Автозапуск** означает, что
  исполнитель ждёт восстановления связи или окончательного расчёта и ещё
  проверит условия запуска. **Отменить автозапуск** (`/stop`) отменяет это
  намерение, но не расчёт позиции. Если автозапуск выключен, торговли без
  нового старта не будет.
* **Проверить ордер** (`/check`) — когда неизвестно, исполнен ли ордер.
  Сверка может записать исполнение по доказательствам Polymarket. Не
  отправляйте ордер повторно. Отмену без исполнения подтверждают в приложении.
* **Проверить расчёт** (`/settlement`) — когда не подтверждён итог раунда.
  Это отдельная разовая проверка Polymarket, а не команда старта. Если
  автозапуск уже разрешён, подтверждение итога может позволить продолжить
  работу. При неудаче проверьте расчёт в приложении. После окончательного
  сбоя автозапуск не включается.
* **Старт после расчёта** запрашивает возобновление, а не новый вход сейчас.
  Как и обычный старт на реальные деньги, он требует подтверждения за 60 секунд.
  **Отмена** аннулирует конкретный запрос. Смена раунда, владельца исполнения
  или параметров риска делает прежнее подтверждение недействительным.
* **Новая серия** (`/new`) доступна только после остановки и расчёта позиций.
  Проверьте базовую ставку и убыток перед подтверждением. При дневном лимите
  дождитесь следующего дня по времени исполнителя.

`/status` and `/balance` name what the balance is: in Paper the virtual book, in Auto the Polymarket wallet, and during a dry run
the wallet plus the virtual dry-run account on a line of its own (the same rule as the window, `src/shared/balance.js`). A wallet
that has not been read yet is reported as *checking*, one that cannot be read as *unavailable*, one that was read earlier but not
lately as *last known*; the virtual book is never given out as the wallet.

The server remains the executor in Zero Mode when the desktop is closed.
Disconnection never authorizes local takeover. Telegram cannot activate an absent
desktop or create another engine. Switching execution remains a desktop operation.

The bot speaks the interface language of the executor: with Russian selected, notifications, replies and buttons
are in Russian (`src/main/telegramRu.js`). Pause alerts use the snapshot attached to the event.
After a reported stop or pause the bot also reports a return to trading. Delivery may be
delayed, so request a fresh snapshot before acting.

## Offline Paper replay

Run `REPLAY_BALANCE=64.24 node scripts/paper-replay.js warmup.csv day1.csv day2.csv > trades.csv`
with consecutive Binance spot BTCUSDT 5m CSVs (microseconds, no headers).
The first file warms SMA200/20. The isolated engine starts a fresh $5 ×2 series
(up to eight steps), never connects to a wallet, and stops after replay.
The Paper entry is assumed at 0.50 with model fees, not the historical Polymarket ask.
The CSV contains settled trades; stderr includes rejections, remaining positions and drawdown.
For button and halt checks with simulated Telegram transport, run
`node src/main/telegramIntegration.test.js`.

## Paper agents

`/agents` shows the paper agents desk ([AGENTS](AGENTS.md)) with Status, Stop,
Start and Report buttons; the menu has an **Agents** button too. `/agents_report`
sends the day's report, `/agents_stop` is the emergency stop (no new paper trades,
open positions are held to resolution), `/agents_start` clears a manual stop or
starts the desk. Automatic halts — the daily loss and the drawdown from the peak —
are cleared only in the app (Agents → Clear halt); Telegram answers with that
instruction. The desk never trades real money, so none of these need a confirmation.

Approved users receive halts, the daily report (at 06:00 UTC by default) and, while
"Trades to Telegram" is on, a digest of paper trades every 60 minutes (0 sends each
trade). The commands act on the desk of the current executor: the server in Zero
Mode, otherwise this computer; each keeps its own paper book.

The V2 lanes (a9 latency arbitrage, a10 LP with rewards) have their own paper
account: `/agents` shows a V2 block apart from the desk's agents, and the daily
report has a V2 section with both certificates. Approved users are also told when
a9's kill switch fires, when a9's verdict is taken, when an a10 phase closes, and
when the watchdog sees a lane down or a feed silent for 3 minutes (and again when
it is back). Stop and the emergency stop pause the lanes too; automatic halts do
not.

## Delivery and limits

Updates are durably marked before handling commands. Replayed updates never
blindly retry a monetary action; after a crash an uncertain action must be checked
against the authoritative state. Notifications use a persistent outbox and retry
with backoff, including Telegram's `retry_after` response for rate limits.

Telegram failures must not stop the trading engine. A lost send response can
produce a duplicate notification: Telegram does not provide an idempotency key
for `sendMessage`. Delivery is not an exactly-once guarantee.

Real-money settlement waits for the final venue outcome;
Telegram receives the final settled event rather than a provisional Binance
win/loss. Paper and dry run remain Binance-based. An already authorized session
can resume after final settlement subject to the engine's checks. See
[RECONCILIATION](RECONCILIATION.md); production fee receipts and account activity
remain unverified.

Protocol reference: [Telegram Bot API](https://core.telegram.org/bots/api).
Production onboarding with a real bot and real-money tests require separate
credentials/authorization; isolated transport tests do not prove live Telegram delivery.
