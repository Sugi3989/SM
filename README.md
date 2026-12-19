# 플레이 대기실 — Steam 게임 목록

Steam 게임 URL/검색으로 등록하고, 모든 방문자에게 공유되는 목록을 정렬·관리하는 GitHub Pages + Supabase 웹앱입니다.

## 현재 구현 범위

- 어두운 반응형 화면, Steam 게임 검색 및 URL 등록, Steam 상세정보를 불러와 등록, App ID 중복 방지
- 등록자 이름 편집, 삭제 확인, PC 드래그 및 모바일 터치 재정렬
- 목록/카테고리/추천 테이블 및 공개 접근 정책, Supabase 실시간 변경 구독
- GitHub Pages 배포 workflow
- 등록 시 추천 목록에서 App ID 제거, 기본 카테고리 삭제 방지
- 매일 Steam 전체 공개 게임 목록을 페이지로 훑고, 추천 이력·등록 게임을 먼저 제외한 뒤 최대 200개 App ID를 균등 무작위 표본으로 검사
- multiplayer·리뷰 수·긍정률·한국어 지원의 고정 기준을 충족하는 후보만 추천하며 부족한 카테고리는 비워 둠
- 추천 이력이 있는 App ID는 모든 카테고리에서 영구 제외하고 DB 반영 RPC에서도 재검사
- Steam 장르와 카테고리의 명시적 규칙으로 여러 카테고리를 찾고 가장 적게 채워진 카테고리에 배정
- 최근 리뷰 표본 SHA-256이 바뀌지 않으면 피지컬 휴리스틱 결과 재사용
- 추천 이력은 게임별 누적 횟수와 최근 추천일로 집계해 오래된 이력이 잘리지 않도록 처리
- 추천 결과 전체를 DB 트랜잭션으로 교체하고 실패 기록을 남기는 갱신 함수, KST 자정 Cron SQL 설정
- OpenRouter `nvidia/nemotron-3-ultra-550b-a55b:free`로 장르/소개/최근 리뷰 요약/피지컬·조작 난이도 분석
- 입력 해시가 바뀔 때만 AI 재분석하고, API 실패·무료 호출 한도에서는 규칙 기반 결과로 추천 갱신을 계속 진행
- 등록 게임과 추천 카드에 AI 장르, 소개, 최근 리뷰 요약, 두 난이도 평가 표시

추천 후보는 Steam 전체 공개 게임 목록을 매번 순차 페이지 조회해 reservoir sampling으로 균등 무작위 선정합니다. 추천 이력 또는 등록 게임은 표본에 넣기 전에 제외합니다. Steam 상세정보와 리뷰를 조회하는 게임은 최대 200개이며, 추가 수집은 하지 않습니다. Steam 전체 목록 조회에는 서버 전용 `STEAM_WEB_API_KEY`가 필요합니다. 고정 조건을 만족하는 게임이 부족한 카테고리는 비워 둘 수 있습니다. `refresh_runs.details`에는 검색 페이지 수, 스캔·제외·표본 수, 카테고리별 후보·추천 수, 빈 카테고리 사유와 AI 요청 한도 상태를 기록합니다. 전체 표본이 무작위이므로 해당 실행에서 적격 게임이 충분하지 않으면 추천이 적거나 없을 수 있습니다.

## 데이터 흐름

```text
브라우저 (GitHub Pages)
  ├─ 추천 후보 → Supabase Edge Function → Steam 전체 게임 목록 무작위 표본
  ├─ 게임 등록 → Supabase Edge Function → Steam appdetails (KR/Korean)
  │              └→ Steam 최근 리뷰 → OpenRouter AI → service-role DB RPC → catalog + registered_games
  └─ 목록/공개 이름·순서·카테고리 → Supabase (anon/publishable key + RLS)

자동 추천: Supabase Cron (KST 00:00) → 서버 함수 → 후보/Steam 데이터 갱신
           → 변경된 후보를 OpenRouter로 묶음 분석 → 조건 검증 → DB 트랜잭션 교체
```

Supabase `service_role`과 OpenRouter API 키는 Edge Function 서버 비밀값으로만 사용합니다. 브라우저에는 프로젝트 URL과 publishable/anon 키만 들어갑니다. 이 앱은 로그인·CAPTCHA·관리자 제한 없이 동작하도록 공개 수정 권한을 주기 때문에 누구나 이름/순서/삭제/카테고리를 바꿀 수 있습니다. 지시서의 무제한 공개 사용 조건과 맞춘 정책이지만 악의적 변경을 막지 못하며, `refresh_runs`는 비공개로 유지됩니다.

## 로컬 실행

1. Node.js 22 이상 설치
2. `npm install`
3. PowerShell에서 `Copy-Item .env.example .env`로 설정 파일을 복사하고 `.env`에 Supabase URL과 publishable key 입력
4. Supabase CLI에 로그인하고 프로젝트에 연결한 뒤 `npx supabase db push --remote=YOUR_PROJECT_REF`를 실행해 모든 마이그레이션을 순서대로 적용합니다.
5. `.env.server`라는 무시된 로컬 파일에 긴 임의 `REFRESH_SECRET`, OpenRouter API 키, 서버 전용 Steam Web API 키를 적습니다. 이 파일은 저장소에 올리지 않습니다.
6. Edge Functions 배포:

```sh
npx supabase login
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push --remote=YOUR_PROJECT_REF
npx supabase secrets set --env-file .env.server --remote=YOUR_PROJECT_REF
npx supabase functions deploy steam-search
npx supabase functions deploy steam-register
npx supabase functions deploy refresh-recommendations
npm run dev
```

`.env.server`에는 `REFRESH_SECRET=...`, `OPENROUTER_API_KEY=...`, `STEAM_WEB_API_KEY=...`를 한 줄씩 넣습니다. `REFRESH_SECRET`은 Cron Vault에 저장하는 값과 같아야 합니다. Steam API 키는 Supabase Edge Function 서버 Secret으로만 저장합니다. Supabase Edge Function 환경의 `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`는 플랫폼 기본 서버 환경변수로 제공됩니다. 서비스 키, Steam API 키와 OpenRouter 키는 GitHub Actions나 클라이언트 `.env`에 넣지 않습니다. 클라이언트 `VITE_` 변수는 빌드 결과에 공개됩니다.

로컬 단위 테스트는 `npm test`, 정적 사이트 빌드는 `npm run build`로 확인합니다.

## GitHub Pages 배포

1. GitHub에서 새 저장소를 만들고 이 폴더의 파일을 `main` 브랜치에 올립니다.
2. 저장소 **Settings → Pages → Build and deployment → Source**에서 **GitHub Actions**를 선택합니다.
3. 현재 workflow에는 이 프로젝트의 URL과 publishable 키가 지정되어 있습니다. 두 값은 브라우저에 노출되는 공개 키입니다. 프로젝트 키를 바꾸면 `.github/workflows/pages.yml`도 수정합니다.
4. `.github/workflows/pages.yml`을 포함해 `main`에 푸시하거나 **Actions → Deploy site to GitHub Pages → Run workflow**를 실행합니다.
5. **Settings → Pages**에서 방문 주소를 확인합니다. 현재 저장소 기준 주소는 `https://sugi3989.github.io/SM/`입니다.

## 서비스·비용 참고

- GitHub Pages/Actions: 정적 사이트 배포와 빌드. 공개 저장소의 일반 사용량은 무료 범위에 속하지만 사용량/정책은 계정과 시점에 따라 확인해야 합니다.
- Supabase: Postgres, Realtime, Edge Functions 및 추후 Cron. 무료 플랜 제한을 초과하거나 장기 미사용 프로젝트를 운영할 때 유료 플랜이 필요할 수 있습니다.
- Steam: 전체 공개 게임 목록은 페이지 조회가 가능한 공식 `IStoreService/GetAppList`를 사용하고, 리뷰는 공식 `IUserReviewsService/GetAppReviews`를 사용합니다. App List에는 서버 Secret의 Web API 키가 필요합니다. 게임 상세정보와 리뷰 요청은 무작위 표본 중 최대 200개로 제한합니다.
- OpenRouter: 앱은 등록 요청과 추천 분석 요청을 KST 날짜별로 합산해 하루 15회까지만 예약합니다. 갱신은 후보를 최대 200개까지 검사하고 추가 수집하지 않습니다. 한도에 도달하면 분석 요청을 중단하지만 Steam 리뷰 검사는 계속하며, 고정 기준을 충족한 후보만 반영합니다. 부족한 자리는 비워 둡니다. AI 분석에 실패해도 추천 자격은 바뀌지 않으며 저장된 규칙 기반 정보만 사용할 수 있습니다.

### 매일 추천 갱신 설정

1. Supabase Dashboard → **Database → Extensions**에서 `pg_cron`과 `pg_net`을 켭니다. **Vault**에서 `project_url`과 `refresh_secret`을 저장합니다. `refresh_secret`은 Edge Function Secrets의 `REFRESH_SECRET`에 등록한 값과 같아야 합니다.
2. Vault를 SQL로 설정하려면 SQL Editor에서 아래를 실행합니다. 두 번째 값은 본인이 생성한 긴 임의 문자열로 바꿉니다.

```sql
select vault.create_secret('https://YOUR_PROJECT_REF.supabase.co', 'project_url');
select vault.create_secret('YOUR_LONG_RANDOM_SECRET', 'refresh_secret');
```

3. SQL Editor에서 `supabase/cron.sql`을 실행합니다. 매일 00:01 UTC, 즉 KST 09:01에 실행하도록 설정되어 있습니다.
4. Dashboard → **Integrations → Cron** 및 **Edge Functions → refresh-recommendations → Logs**에서 실행 여부를 확인합니다. 실패하면 이전 카탈로그와 추천 목록은 트랜잭션 교체 전 상태로 남고, 다음 날 다시 시도합니다.

개선 여지:

1. 제한된 검색 후보 편향을 줄일 Steam 허용 범위의 더 나은 후보 수집 방안과 호출량 검증
2. SQL RPC 동시 등록·정렬, 잘못된 API 응답, 스케줄 실패, UI 동작에 대한 추가 확인과 모바일 실기기 확인

Steam 후보 데이터는 먼저 모두 수집한 뒤 카탈로그 갱신, 추천 이력 저장, 추천 목록 교체를 하나의 데이터베이스 RPC 트랜잭션으로 반영합니다. 수집 또는 DB 반영에 실패하면 직전 카탈로그와 추천 목록이 유지되고 실패 기록을 남깁니다. Steam 호출 자체는 최대 3회 지수형 대기로 재시도하고 무한 재시도하지 않습니다.

할인 종료 시각은 현재 Steam appdetails 결과에서 신뢰할 수 있게 받지 못하므로 저장하지 않습니다. 추천 화면에 실제 리뷰 값이 없는 경우 수치를 만들어 표시하지 않도록 카탈로그에서 빈 값으로 취급합니다.

## 확인 결과

- `npm run build`: 통과 (Vite production build)
- `npm test`: 고정 추천 조건·200개 상한·이력 영구 제외·카테고리 균형·신작 우선순위·DB 반영 방어 테스트 통과
- Edge Function 모듈 구문 빌드 통과, Supabase DB 마이그레이션과 3개 함수 배포 확인
- OpenRouter 분석 실행 확인: AI 분석 20개, 당일 추천 15개 저장; 등록 화면과 추천 카드에 AI 결과를 보여주는 빌드 통과
- GitHub Pages workflow 성공, 공개 페이지 HTTP 200 확인
- Steam 공개 API 스모크 확인: 한국어 Storefront 검색, KRW 가격/한국어 장르·출시일·멀티플레이 카테고리, 새 리뷰 API의 전체 집계와 20개 표본 형식을 실제 읽기 전용 요청으로 확인
- 로컬 브라우저: 데스크톱 기본 화면과 모바일 폭, 추천 탭의 장르 선택창 확인
- 실제 새 게임 등록과 모바일 터치 실기기 검증은 아직 수행하지 않았습니다. 등록은 공유 목록을 실제로 바꾸므로 운영자가 직접 확인할 수 있습니다.
