# pi-mailbox

`pi-mailbox`는 [pi](https://pi.dev) 1.6+ 확장입니다. pi 세션에 도착한 메일을 메일함에 쌓아 두었다가, 세션이 idle 상태가 되면 큐처럼 하나씩 처리합니다. 긴급한 경우에는 진행 중인 작업에 내용을 보강하거나(amend), 작업을 중단시키고 보고를 받을 수 있습니다(cancel).

외부에서 pi에 프롬프트를 입력하거나 턴을 시작하지 않습니다. 언제 메일을 처리할지는 각 pi 세션 안의 확장이 결정합니다.

## 동작 방식

| 종류 | 처리 시점 |
|---|---|
| 일반 메일 | pi가 idle 상태이고, editor가 비어 있고, 입력이 일정 시간 없을 때 한 묶음씩 처리합니다. |
| 작업 중 도착한 action 메일 | 실행 중인 턴에 메일 ID, 발신자, 제목만 한 줄로 알립니다. 메일마다 한 번만 알리고, 메일 자체는 턴이 끝난 뒤 처리합니다(HAM 백엔드). |
| amend(보강) | 에이전트가 원본 메일의 thread를 처리하는 중이면 steer로 현재 작업에 반영합니다. 그렇지 않으면 idle 상태에서 가장 먼저 처리합니다. editor에 초안이 있으면 기다립니다. |
| cancel(취소) | 원본이 아직 대기 중이면 회수만 하고 아무것도 전달하지 않습니다. 에이전트가 그 thread를 처리하는 중이면 초안이 있어도 작업을 중단(abort)합니다. 이어서 지금까지 한 일을 송신자에게 보고하는 턴을 시작합니다. |

- amend와 cancel은 자신이 보낸 메일에만 쓸 수 있습니다.
- 메일함을 보는 것만으로는 메일이 처리된 것으로 기록되지 않습니다. 세션 기록에 메일 내용이 들어간 것을 확인한 뒤에만 전달 완료로 기록합니다.

## 백엔드

`PI_MAILBOX_BACKEND`(`auto`, `ham`, `local`)로 고르며, 기본값은 `auto`입니다.

- **HAM:** Herdr 안에서 [HAM](https://github.com/zerodice0/herdr-agent-messenger) 플러그인을 찾으면 HAM ledger를 사용합니다.
  - repo와 호스트를 넘나드는 주소 지정, 역할, hop과 시간당 횟수 제한을 HAM이 담당합니다.
  - 에이전트는 HAM skill CLI(`mail send`, `mail amend`, `mail cancel`)를 씁니다.
  - 사용자는 HAM Mailbox의 Threads에서 `u`(amend)와 `c`(cancel)를 씁니다.
  - pi 세션 식별에 Herdr pi 통합(`herdr integration install pi`)이 필요합니다.
- **local:** 그 밖의 경우에는 같은 호스트에 있는 pi 세션끼리 파일 메일함(`~/.pi/agent/mailbox`, 변경은 `PI_MAILBOX_DIR`)을 공유합니다.
  - HAM이나 Herdr가 없어도 동작합니다.
  - 에이전트는 `mailbox_send`, `mailbox_list`, `mailbox_handle`, `mailbox_agents`, `mailbox_amend`, `mailbox_cancel` 도구를 씁니다.
  - 사용자는 `/mail` 명령을 씁니다.
  - 호스트 간 전송, 역할, 권한 구분은 없습니다. 자신이 보낸 메일만 고칠 수 있다는 규칙과 hop, 시간당 횟수 제한은 그대로 적용됩니다.

한 호스트 안에서도 HAM 백엔드를 쓰는 세션과 local 백엔드를 쓰는 세션끼리는 메일을 주고받지 못합니다.

## 설치

```sh
pi install git:github.com/zerodice0/pi-mailbox
```

pi가 저장소를 `~/.pi/agent/git/github.com/zerodice0/pi-mailbox`에 받아 두고 거기서 확장을 읽습니다. 갱신할 때는 다음 중 하나를 실행합니다.

```sh
pi update --extensions                           # 설치한 확장을 모두 갱신
pi update git:github.com/zerodice0/pi-mailbox    # 이 확장만 갱신
```

설치하거나 갱신한 뒤에는 실행 중인 pi 세션에서 `/reload`를 실행하거나 세션을 다시 시작해야 적용됩니다.

코드를 고치려는 경우에만 저장소를 직접 받아 그 경로를 설치합니다(`git clone … && pi install <경로>`). 이때는 그 체크아웃의 파일이 그대로 읽힙니다.

## 사용법

| 명령 | 설명 |
|---|---|
| `/mail`, `alt+m`, `ctrl+shift+m` | 이 세션의 메일함 패널을 열거나 닫습니다. 보기만 하며 처리로 기록하지 않습니다. |
| `/mail board [on\|off\|reset]` | 패널을 켜거나 끕니다. `reset`은 패널을 editor 위의 원래 자리로 되돌립니다. |
| `/mail history` | 패널을 History 탭으로 엽니다. 이 세션이 받은 메일과 보낸 메일을 최근 순으로 보여 줍니다. `/mail inbox`는 Inbox 탭으로 돌아갑니다. |
| `/mail devices` | 패널을 Devices 탭으로 엽니다. HAM 백엔드에서만 쓸 수 있으며, 등록된 호스트의 테스트 기기를 누가 점유하고 있는지 보여 줍니다. |
| `/mail read [inbox\|history]` | 메일 브라우저를 엽니다. 위에는 메일 목록이, 아래에는 고른 메일의 전문이 나옵니다. 탭을 주지 않으면 패널에서 고른 메일이 있는 탭을 엽니다. 패널에서 고른 메일이 없으면 대기 중인 메일이 있을 때 Inbox를, 없을 때 History를 엽니다. |
| `/mail read <ID>` | ID가 그 글자로 시작하는 메일을 브라우저의 전체 보기로 엽니다. |
| `/mail why` | 대기 중인 메일이 지금 처리되는지, 처리되지 않는다면 어떤 조건 때문인지 보여 줍니다. 최근 기록 몇 줄과 기록 파일 경로도 함께 보여 줍니다. 보기만 하며 처리로 기록하지 않습니다. |
| `/mail agents` | 메일을 보낼 수 있는 pi 세션을 보여 줍니다. |
| `/mail send <대상> [--fyi] <내용>` | 사용자로서 메일을 보냅니다. |
| `/mail reply <ID> <내용>` | 받은 메일에 답장합니다. |
| `/mail sent` | `/mail`로 보낸 메일을 보여 줍니다. |
| `/mail amend <ID> <내용>` | 자신이 보낸 메일을 긴급 보강합니다. |
| `/mail cancel <ID> [사유]` | 자신이 보낸 메일을 취소합니다. |
| `/mail recover <ID> applied\|requeue` | 전달 여부가 불확실한 메일을 정리합니다. |

메일함 패널은 사용 한도(quota) 패널, pi-team 패널과 같은 테마와 틀을 씁니다. 폭은 50칸이고, 오른쪽 아래 editor 바로 위에 뜹니다.

- 패널이 떠 있어도 입력은 그대로 할 수 있습니다. 열려 있는 동안 새 메일과 상태 변화를 바로 반영합니다.
- 목록은 세션이 처리할 순서(cancel, amend, action, FYI)대로 보여 줍니다. 아래쪽에는 고른 메일의 송신자와 본문 앞부분을 보여 줍니다.
- 탭은 세 개입니다. 탭 이름을 클릭하거나 `/mail inbox`, `/mail history`, `/mail devices`로 바꿉니다.
  - **Inbox**는 아직 처리하지 않은 메일입니다.
  - **History**는 이 세션이 받은 메일(←)과 보낸 메일(→)을 최근 순으로 보여 줍니다.
  - **Devices**는 HAM의 기기 현황(`ham device board`)입니다. 기기마다 호스트, 이름, 점유한 에이전트와 점유 시간을 보여 줍니다. `●`는 점유 중, `○`는 비어 있음, `!`는 정리되지 않은 점유(점유한 세션이 끝났거나 기기가 보이지 않음)입니다. 기기를 고르면 아래에 기기 ID, 상태, 점유한 pane과 저장소가 나옵니다. 보기만 하며, 점유와 해제는 `ham device claim`/`release`로 합니다. 탭이 보이는 동안 30초마다 다시 읽습니다. local 백엔드에서는 이 탭이 없습니다.
- 고른 메일의 줄이나 아래쪽 상세를 클릭하면 메일 브라우저가 그 메일의 전체 보기로 뜹니다.
- 메일 브라우저(`/mail read`)는 떠 있는 동안 키 입력을 가져갑니다. 패널과 마찬가지로 보기만 하며 처리로 기록하지 않습니다.
  - 목록 화면: `↑` `↓`(또는 `j` `k`)로 메일을 고르고, `tab`(또는 `←` `→`)으로 Inbox와 History를 바꿉니다. `PgUp` `PgDn`(또는 `space`), `Home` `End`로 아래 본문을 스크롤합니다. `enter`는 전체 보기, `esc`는 닫기입니다.
  - 전체 보기: 메일 한 통을 더 높게 보여 줍니다. `↑` `↓`, `PgUp` `PgDn`, `Home` `End`(또는 `g` `G`)로 스크롤하고, `←` `→`(또는 `p` `n`)로 같은 목록의 앞뒤 메일로 넘어갑니다. `esc`나 `enter`는 목록 화면으로 돌아가고, `q`는 브라우저를 닫습니다.
  - 마우스: 목록의 줄을 클릭하면 그 메일을 고르고, 고른 줄을 다시 클릭하면 전체 보기로 엽니다. 목록 위에서 휠을 굴리면 메일을 고르고, 본문 위에서 굴리면 스크롤합니다.
- History는 백엔드가 보관 중인 메일만 보여 줍니다(최근 100통까지). HAM 백엔드에서는 Herdr pane 기준이라, 같은 pane에서 pi를 다시 띄우면 앞 세션의 메일도 함께 보입니다. HAM 백엔드에서 그보다 오래된 스레드나 다른 세션의 메일은 HAM Mailbox에서 봅니다.
- 마우스로 메일을 클릭하거나 휠을 굴리면 다른 메일을 고를 수 있습니다. 제목 줄을 끌면 패널을 옮길 수 있고, 옮긴 위치는 `~/.pi/agent/mailbox/board.json`에 저장됩니다.
- 마우스 조작은 pi의 fullscreen 모드(`tuiMode`의 기본값)에서만 동작합니다.
- `ctrl+shift+m`은 수정 키를 구분해서 보내는 터미널(kitty keyboard protocol 또는 modifyOtherKeys)에서만 동작합니다. Linux에서는 입력기(fcitx5, IBus)가 이 조합을 가로챌 수도 있습니다. 이런 환경에서는 `alt+m`을 씁니다.

메일이 세션에 전달되면 대화 기록에는 `✉ mail` 카드가 표시됩니다. 카드에는 종류, 송신자, 본문만 보이고, 에이전트용 처리 지침과 전송 표지는 숨깁니다. `ctrl+o`(도구 출력 펼치기)를 누르면 에이전트가 받은 전체 텍스트를 볼 수 있습니다.

`<ID>`에는 목록에 보이는 앞 8자리처럼, 6자 이상의 접두어를 써도 됩니다. `/mail send`, `/mail reply`, `/mail amend`, `/mail cancel`, `/mail recover`는 local 백엔드에서만 동작하며, HAM 백엔드에서는 HAM Mailbox를 씁니다.

상태 표시줄의 `mail ✉ 3 !1 …`은 대기 중인 메일 수, 긴급 메일 수, 처리 중인 묶음을 뜻합니다. HAM 백엔드에서는 `HAM ✉ 3 !1 …`처럼 앞에 `HAM`이 표시됩니다.

### 갱신 알림

pi는 확장 코드를 프로세스가 시작할 때와 `/reload`할 때만 읽습니다. `pi update`(또는 개발 체크아웃의 `git pull`)로 코드를 갱신해도 실행 중인 세션은 옛 코드로 계속 동작하고, `/new`나 `/resume`으로도 바뀌지 않습니다. 설치된 코드가 세션이 읽은 commit보다 앞서면 입력창 위에 다음 한 줄이 뜹니다. `/reload`를 실행하면 사라집니다.

```
updated on disk, /reload to use: pi-mailbox f03978c→e0337c7
```

## 설정(local)

`~/.pi/agent/mailbox/config.json`에서 처리 조건을 바꿀 수 있습니다.

```json
{ "idle_minutes": 1, "coalesce_seconds": 10, "wakes_per_hour": 12, "max_hop": 10 }
```

- `idle_minutes`: 마지막 입력 이후 기다리는 시간(분)입니다. 방금 띄워서 아직 아무것도 입력하지 않은 세션은 기다리지 않고 바로 처리합니다.
- `coalesce_seconds`: 새 메일을 모아서 처리하기 위해 기다리는 시간(초)입니다.
- `wakes_per_hour`: idle 상태에서 자동으로 시작하는 턴의 시간당 최대 횟수입니다. 에이전트끼리 답장을 무한히 주고받는 것을 막습니다.
- `max_hop`: 답장이 이어질 수 있는 최대 횟수입니다.

FYI 메일은 따로 600초를 모았다가 처리합니다.

## 개발

```sh
bun test ./tests
```

설계는 [`docs/DESIGN.md`](docs/DESIGN.md)에, 관리 방식은 [`docs/HANDOFF.md`](docs/HANDOFF.md)에 있습니다.

## 라이선스

MIT
