# inbox

릴스·게시물 없이 친구들과 메시지에 집중하는 앱이에요.
GitHub Pages(무료) + Firebase(무료 요금제) + Cloudflare Workers(무료, 알림용)로 돌아가요.

## 주요 기능
- 아이디 가입 + **이메일 인증**, 아이디 또는 이메일로 로그인, 비밀번호 찾기·변경, **계정 전환**(최대 5개, 프로필 탭 두 번 탭), 아이디 변경(2주에 한 번), 계정 탈퇴
- 팔로우, 비공개 계정, 팔로우 요청, **차단**
- 1:1·그룹 메시지, 사진(앱 카메라), **음성 메시지**(최대 60초), 메시지 요청함, 읽음 표시, 안 읽은 메시지 시작 표시, **입력 중...** 표시
- 말풍선 꾹 누르기: 공감 이모지, 답장, 고정(최대 3개), 복사, 삭제 · 두 번 톡톡 ❤️ · 스와이프 답장 · 왼쪽으로 밀어 보낸 시간 보기
- **빠른 버튼**: 종이비행기(기본) / 노크 — 탭하면 보내고, 꾹 누르면 더 세게
- **채팅방 설정**: 테마 9가지, 서로에게만 보이는 별명, 단체방 표지, 빠른 버튼 고르기
- 음성·영상 통화
- **스토리**(일반·친한 친구, 글자 위치 옮기기, 답장하면 채팅에 스토리가 작게 표시), **담벼락**, **Q&A**
- **집중모드**(정한 시간 동안 메시지·검색만, 중간에 못 끔, 알림 안 옴, 계정 전환 불가) + **기록 탭**(오늘·어제 집중한 시간)
- 푸시 알림(보고 있는 채팅방은 알림 안 옴), 탭 좌우로 밀어 넘기기, 당겨서 새로고침, 알림 최근 20개
- 아이디·**이름**으로 사람 검색, 모든 검색창에 ⓧ 지우기 버튼
- **활동 상태**(초록 점·"N분 전 활동", 설정에서 끄기 가능)
- **리퀴드 글래스** 느낌의 화면(iOS 26 이상 아이폰에서 자동, 설정에서 자동/켜기/끄기) · 종이비행기 새로고침
- 메시지함에서 채팅 꾹 누르기: 읽음으로 표시 · **알림 끄기**(종이비행기·노크는 옴) · 나에게서 삭제

## 폴더
| 파일 | 하는 일 |
|---|---|
| `index.html`, `style.css`, `app.js`, `sw.js`, `manifest.webmanifest`, `icons/` | 앱 (GitHub에 올림) |
| `firebase-config.js` | 내 Firebase 정보 + 알림 서버 주소 (GitHub에서 직접 고침) |
| `firestore.rules` | 보안 규칙 (Firebase 콘솔 → Firestore → 규칙에 붙여넣고 게시) |
| `worker.js` (따로 받은 파일) | 알림 서버 (Cloudflare Worker 편집기에 붙여넣고 Deploy) |

## firebase-config.js 모양
```js
export const firebaseConfig = { apiKey: "...", authDomain: "...", projectId: "...", storageBucket: "...", messagingSenderId: "...", appId: "..." };
export const APP_NAME = "DM";            // 지금은 쓰지 않아요 (그대로 둬도 됨)
export const PUSH_SERVER_URL = "https://dm-push.내주소.workers.dev";   // 알림 서버 주소
```

## Firebase 콘솔에서 해 둘 것
1. Authentication → 로그인 방법 → **이메일/비밀번호** 켜기
2. Authentication → 설정 → **승인된 도메인**에 `cosvea.github.io` 추가
3. Authentication → **템플릿** → 언어를 **한국어**로
4. Firestore → 규칙 → `firestore.rules` 붙여넣고 **게시** (규칙이 바뀔 때마다 다시)

## Cloudflare (알림 서버)
1. Workers & Pages → `dm-push` Worker → Edit code → `worker.js` 붙여넣기
2. 맨 위 `FIREBASE_PROJECT_ID`(프로젝트 ID), `APP_URL`(앱 주소) 확인 → **Deploy**
3. Settings → Bindings → KV namespace **`SUBS`** 연결 (처음 한 번)
4. Worker 주소를 브라우저로 열어 `"ok":true`가 나오면 성공

## 업데이트할 때
- `sw.js` 맨 위 `dm-shell-v숫자`가 올라가 있어야 친구들 폰에 새 버전이 적용돼요 (받은 파일은 이미 올려 둠).
- 앱을 완전히 껐다 켜면 새 버전이 적용돼요. 아이콘·이름은 홈 화면 아이콘을 지우고 다시 추가해야 바뀌어요.

## 알아둘 점
- 무료 한도: 하루 읽기 5만·쓰기 2만, 저장 1GB. 친구들끼리 쓰기에는 충분해요.
- 아이폰 알림은 iOS 16.4 이상 + **홈 화면에 추가한 앱**에서만 와요.
- 삼성폰은 배터리 절전 때문에 알림이 늦을 수 있어요. 앱 설정 → 알림 → 안내 참고.
- 통화는 둘 다 앱을 켜 두고 있을 때 연결돼요. LTE에서 자주 실패하면 `app.js`의 `ICE_SERVERS`에 TURN 서버를 추가해요.
