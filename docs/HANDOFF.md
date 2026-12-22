# 인계: rogallyx에서 pi-mailbox 관리

## 소유와 위치

- **저장소:** `https://github.com/zerodice0/pi-mailbox`(공개, MIT)이며, 기준 branch는 `main`입니다.
- **관리 주체:** **rogallyx**의 `~/workspace/development/pi-mailbox` 체크아웃과, 그 Herdr workspace에서 실행하는 pi 세션입니다. 이 세션이 저장소의 단일 조율자로서 이슈, branch, 병합, push를 맡습니다.
- **다른 호스트:** Mac Studio, macbook-pro, winmini 등은 사용자 입장에서만 씁니다. pi 설정(`~/.pi/agent/settings.json`의 `packages`)에 `git:github.com/zerodice0/pi-mailbox`로 등록되어 있고, pi가 `~/.pi/agent/git/github.com/zerodice0/pi-mailbox`에 받아 둔 코드를 읽습니다. `pi update`로만 갱신하며 직접 수정하지 않습니다. rogallyx만 개발 기기라 관리 체크아웃을 로컬 경로로 설치해 씁니다.

## HAM과의 관계

- **HAM 쪽 지원:** HAM(`zerodice0/herdr-agent-messenger`)에 pi 수신기 지원이 있습니다. pi 등록(`client=pi`), 긴급 claim, schema 13의 `urgency`, `mail amend`/`mail cancel`, Mailbox Threads의 `u`/`c`가 그것입니다. HAM 백엔드는 이 기능을 사용합니다.
- **변경 순서:** HAM 프로토콜에 맞춰야 하는 변경은 HAM 저장소에 먼저 반영합니다. HAM은 모든 호스트를 함께 업그레이드해야 합니다.
- **HAM 없이 쓰는 경우:** HAM이 없거나 Herdr 밖이면 local 백엔드로 동작합니다(`PI_MAILBOX_BACKEND`로 강제할 수 있습니다).

## 배포 상태 (2026-12-22)

| 호스트 | pi-mailbox | HAM | Herdr pi 통합 |
|---|---|---|---|
| Mac Studio | `01405eb`(git 소스, `pi update`) | `43ef2c9`(GitHub 설치, `ham rollout`) | v9 |
| macbook-pro | `01405eb`(git 소스, `pi update`) | `43ef2c9`(GitHub 설치, `ham rollout`) | v9 |
| winmini | `01405eb`(git 소스, `pi update`) | `43ef2c9`(로컬 체크아웃) | v9 |
| rogallyx | `01405eb`(관리 체크아웃) | `43ef2c9`(로컬 체크아웃) | v9 |
| EdgeDX_Cloud_Development_Server (`sjum-u22`) | `01405eb`(git 소스, `pi update`) | `43ef2c9`(GitHub 설치, macbook-pro에서 `ham rollout`) | 미확인 |
| EdgeDX_AI_Bridge_Development_Server (`EDX-DEV2`) | `01405eb`(git 소스, `pi update`) | `43ef2c9`(GitHub 설치, macbook-pro에서 `ham rollout`) | 미확인 |
| winmax2 | `5076905`(git 소스, `pi update`) | `dc42031`(ported 로컬 사본에 rsync, 2026-11-28) | 미확인 |

- winmax2를 뺀 6대의 두 열은 2026-12-22에 확인한 값입니다. winmax2는 전원이 꺼져 있어 갱신하지 못했고, 이전에 확인한 값을 그대로 두었습니다. 켜지면 두 가지를 모두 갱신해야 합니다.
- pi는 확장 코드를 프로세스 시작과 `/reload` 때만 읽습니다. `/new`와 `/resume`은 이미 읽은 코드를 그대로 씁니다. `e0337c7`부터는 체크아웃이 세션이 읽은 commit보다 앞서면 입력창 위에 `updated on disk, /reload to use: pi-mailbox <읽은 commit>→<현재 commit>` 한 줄이 뜹니다. `src/updates.ts`는 pi-team의 `updates.ts`(`d8a2a95`)를 그대로 복사한 파일이며, 다른 pi 확장의 사본과 한 줄을 함께 씁니다. 고칠 점은 pi-team에서 고쳐 다시 복사합니다.
- HAM `dc42031`부터 `pi_observed_idle`을 지원합니다. 이 HAM에서는 pi가 직접 확인한 idle로 깨우며, Herdr turn 상태를 보지 않습니다. 그보다 옛 HAM에서는 turn 상태로 판단합니다.
- pi-mailbox는 HAM plugin root를 요청할 때마다 새로 찾으므로, HAM 갱신으로 root 경로가 바뀌어도 `/reload`가 필요하지 않습니다. pi-mailbox 자체를 갱신했을 때만 `/reload`가 필요합니다.
- pi-mailbox 표의 commit은 각 호스트에서 pi가 읽는 코드의 기능 commit입니다(그 뒤의 이 문서 갱신 commit은 적지 않습니다).
- **배포 절차(2026-12-01부터):**
  1. 관리 체크아웃에서 commit하고 GitHub `main`에 push합니다.
  2. 각 호스트에서 `pi update git:github.com/zerodice0/pi-mailbox`를 실행합니다. `pi update --extensions`는 설치된 pi-* 확장을 모두 갱신합니다. 의존성 설치도 pi가 합니다.
     - macOS 호스트의 로그인 셸은 fish이므로 `ssh <host> 'bash -s' < script`로 보내고, 스크립트에서 PATH에 node(fnm)와 `/opt/homebrew/bin`(Linux는 `~/.local/bin`)을 넣습니다.
     - EdgeDX 서버는 macbook-pro를 거쳐 같은 명령을 실행합니다.
  3. `git -C ~/.pi/agent/git/github.com/zerodice0/pi-mailbox log --oneline -1`로 받은 commit을 확인합니다. 로드 경로까지 확인하려면 `(echo '{"id":"1","type":"get_commands"}'; sleep 10) | pi --mode rpc --no-session`에서 `mail` 명령의 `sourceInfo.path`를 봅니다.
  4. 실행 중인 세션은 `/reload`해야 반영됩니다. 입력창 위의 갱신 알림 줄이 그 시점을 알려 줍니다.
- 호스트의 `~/workspace/development/pi-mailbox` 클론은 남아 있지만 git 소스로 바꾼 호스트에서는 더는 읽히지 않습니다. 그 클론을 pull해도 배포되지 않습니다. EdgeDX 서버 두 대는 pi-mailbox 항목만 git 소스로 바꿨습니다(EDX-DEV2의 백업은 `~/.pi/agent/settings.json.bak-20261201-150349-pi-mailbox`). 그 서버의 다른 pi-* 확장은 각 저장소의 관리 세션이 맡습니다.
- 여러 세션이 `/tmp`에 같은 이름의 스크립트를 쓰면 서로 덮어씁니다. 원격으로 보낼 스크립트는 `mktemp`로 만듭니다.
- winmax2의 HAM은 git이 없는 ported 사본(`~/.config/herdr/plugins/ported/herdr.agent-messenger`)이라 `ham rollout`을 쓸 수 없습니다. ledger를 백업하고(`ledger.pre-dc42031.sqlite3`), `~/workspace/development/herdr-agent-labels`를 pull한 뒤 `.git`, `tests`, `docs`, `.agents`, `.claude`, `README*`를 빼고 같은 경로로 `rsync --delete`합니다. 경로가 그대로라 다른 호스트의 peer 등록은 바꾸지 않아도 되지만, winmax2 쪽의 macbook peer(`--ssh-alias macbook`)는 다시 등록해야 합니다. skill은 체크아웃에서 `python3 -m ham skill-installer install all`로 설치합니다.
- EdgeDX 개발 서버 두 대는 macbook-pro의 HAM peer입니다(SSH 별칭은 macbook-pro 기준). 관리 체크아웃에서는 macbook-pro를 거쳐 접속합니다. HAM을 갱신할 때 이 두 서버도 함께 갱신해야 합니다. 갱신 전에는 HAM이 `a53a293`(schema 12)이라 pi-mailbox 등록이 `unsupported_client`로 계속 실패했습니다. 갱신 전 ledger 백업은 각 서버의 `ledger.pre-194be93.sqlite3`에 있습니다.
- 2026-12-22에 갱신한 6대의 HAM ledger는 schema 14입니다. HAM skill 사본도 갱신했습니다.
- GitHub 설치는 갱신할 때마다 plugin root 경로가 바뀝니다. HAM을 갱신하면 peer 등록(rogallyx·winmini→Mac Studio·macbook-pro, Mac Studio↔macbook-pro, macbook-pro↔EdgeDX 두 대)을 다시 하고, ham worker를 TERM한 뒤 `ledger worker ensure`로 새 root에서 다시 띄워야 합니다. `reload-config`만으로는 worker가 바뀌지 않습니다.
- 실행 중이던 pi 세션은 `/reload`를 실행하거나 다시 시작해야 확장이 적용됩니다. 사용자가 고른 세션만 다시 시작합니다.

## 실제 환경 검증 (Mac Studio, HAM 백엔드)

Herdr에 일회용 pi 세션을 띄우고 사용자 자격으로 메일을 보내 확인했습니다.

- **수신기 등록:** 세션이 `client=pi`, `extension_present=1`로 등록되었습니다.
- **idle 자동 처리:** idle 상태의 세션이 action 메일을 자동으로 처리했습니다. 기록은 `via=wake`, `delivered`이고, 근거는 `pi:accepted-journal:…`입니다.
- **cancel:** 실행 중이던 `sleep 90`이 `Command aborted`로 중단되었습니다. 이어서 cancel이 `via=urgent`로 주입되었고 보고 턴이 시작되었습니다.
- **발견한 문제:** 사용자(`user@HOST`)에게는 메일 주소가 없어서, 에이전트가 메일로 보고할 수 없었습니다. HAM `194be93`과 local 백엔드 모두, 사용자에게 보내는 보고는 응답으로 하도록 지침을 고쳤습니다.
- **미검증 항목:** local 백엔드는 실제 모델로 아직 검증하지 않았습니다(단위 테스트와 e2e 테스트만 있습니다).

## 실제 환경 검증 (rogallyx, Linux, HAM 백엔드, 2026-11-25)

일회용 pi 세션(`claude-haiku-5-5`)을 Herdr workspace에 띄우고, 관리 세션이 에이전트 자격으로 메일을 보내 확인했습니다. 시험 세션과 작업 디렉터리는 정리했습니다.

- **수신기 등록:** `client=pi`, `extension_present=1`로 등록되었습니다. auto 선택은 `ham`이었습니다.
- **idle 자동 처리:** `via=wake`, `delivered`로 기록되었고, 근거는 `pi:accepted-journal:…`입니다. 송신부터 전달까지 약 2.5분 걸렸습니다(입력 정지와 coalesce 대기).
- **amend:** 실행 중인 run에 steer로 주입되었습니다(`via=urgent`). 세션 기록에서 tool result 바로 다음, 같은 run 안에 들어갔고, 에이전트가 보강 내용을 반영했습니다.
- **cancel:** `sleep 120` 도중에 cancel을 보내자 명령이 중단되었습니다. 다음 단계는 실행되지 않았고, 에이전트가 응답으로 보고했습니다.
- **메일함 패널과 카드:** `alt+m`, `ctrl+shift+m`(CSI u), `/mail`로 열고 닫았습니다. 사용 한도 패널, pi-team 패널과 함께 띄워 오른쪽에 쌓이는 모습을 확인했습니다. 패널을 연 채로 메일을 보내고 회수했을 때 바로 반영되었습니다. 전달된 메일은 대화 기록에 `✉ mail` 카드로 표시되었습니다. 마우스 끌기는 SGR 입력을 직접 넣어서만 확인했습니다.

## 남은 작업

1. **winmax2:** 온라인이 되면 HAM을 갱신하고(같은 commit), pi-mailbox를 설치합니다. 그 전까지 winmax2는 긴급 메시지(`urgency`가 있는 payload)를 `invalid_message`로 거부합니다.
2. **실제 세션 검증:** local 백엔드를 실제 모델로 검증합니다. HAM 백엔드는 macOS와 Linux에서 모두 검증했습니다.
3. **local 백엔드 운영 확인:** 여러 세션이 동시에 쓸 때의 잠금 대기 시간과 `fs.watch` 동작을 확인합니다.
4. **HAM skill 문서:** HAM skill이 pi 메일함 overlay를 `/ham-mailbox`라고 적고 있습니다. 실제 명령은 `/mail`(`alt+m`, `ctrl+shift+m`)이므로 HAM 저장소에서 고쳐야 합니다.

## 지켜야 할 계약

- 외부에서 pi에 메시지를 밀어넣거나 턴을 시작하지 않습니다. bell은 알림 역할만 합니다.
- 메일을 읽는 것만으로 ACK하지 않습니다. 세션 기록에서 정확히 일치하는 항목을 확인했을 때만 전달 완료로 기록합니다.
- 불확실한 전달은 다시 주입하지 않습니다(`/mail recover` 또는 HAM 운영자 복구를 씁니다).
- 시험 산출물과 작업 파일은 `/tmp`에 두지 않습니다. 시험용으로 띄운 pi 세션은 직접 정리합니다.
