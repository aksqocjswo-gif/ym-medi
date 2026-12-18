# 의료기기 수익률 분석 프로그램 (공개 웹사이트)

식약처 허가품목 · 심평원 치료재료 급여기준 · 여신 금융비용을 반영한 품목별 수익성 분석 웹사이트입니다.
로그인 없이 주소만 알면 누구나 쓸 수 있습니다.

## 구조
- **GitHub Actions** (무료): 매주 월요일 새벽 3시에 공공데이터포털 API에서 전체 데이터를 받아 `public/data/*.json`을 만듭니다. 인증키는 GitHub 비밀값(Secrets)에만 저장되어 외부에 노출되지 않습니다.
- **Firebase Hosting** (무료 Spark 요금제): 웹사이트(`public/index.html`)와 데이터 파일을 제공합니다.
- 웹사이트는 받아 둔 데이터로 검색 · 급여구분 · 같은 군 · 마진 계산을 즉시 처리합니다.

## 처음 한 번 설정하기

### 1. Firebase 프로젝트
1. https://console.firebase.google.com → **프로젝트 추가** (예: `medical-margin`). Google 애널리틱스는 꺼도 됩니다.
2. 왼쪽 메뉴 **빌드 → Hosting → 시작하기**를 누르고 안내 화면은 끝까지 **다음**만 누릅니다(명령어는 실행하지 않아도 됩니다).
3. **프로젝트 설정(톱니바퀴) → 일반**에서 **프로젝트 ID**를 적어 둡니다.
4. **프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성**을 눌러 JSON 파일을 받습니다. (이 파일은 다른 사람에게 보내지 마세요.)

### 2. GitHub 저장소
1. https://github.com/new 에서 새 저장소를 만듭니다 (예: `medical-margin`, Private 추천).
2. **Add file → Upload files**로 이 폴더의 파일을 모두 올립니다. `.github` 폴더도 꼭 함께 올려야 합니다.
   - `.github` 폴더가 안 올라가면: **Add file → Create new file**에서 이름을 `.github/workflows/update-and-deploy.yml`로 입력하고 같은 파일 내용을 붙여넣습니다.

### 3. GitHub 비밀값(Secrets) 3개
저장소 **Settings → Secrets and variables → Actions → New repository secret**

| 이름 | 값 |
|---|---|
| `DATA_GO_KR_KEY` | 공공데이터포털 **일반 인증키(Decoding)** |
| `FIREBASE_PROJECT_ID` | 1-3에서 적어 둔 프로젝트 ID |
| `FIREBASE_SERVICE_ACCOUNT` | 1-4에서 받은 JSON 파일 내용 **전체** (메모장으로 열어 복사) |

공공데이터포털에서 아래 3개 API가 활용신청(승인) 되어 있어야 합니다.
- 식품의약품안전처_의료기기 품목허가 정보
- 식품의약품안전처_의료기기 UDI/EDI 정보 조회 서비스
- 건강보험심사평가원_치료재료정보조회서비스

### 4. 첫 실행
저장소 **Actions → 데이터 갱신 및 배포 → Run workflow**.
처음에는 전체 데이터를 받느라 수십 분~2시간쯤 걸릴 수 있습니다. 끝나면 아래 주소에서 열립니다.

`https://<프로젝트 ID>.web.app`

## 이후
- 데이터는 매주 자동으로 갱신됩니다. 바로 갱신하려면 **Run workflow**를 누르세요.
- 화면(`public/index.html`)만 고쳐서 올리면 API를 부르지 않고 이전 데이터로 바로 배포합니다.
- 한 API가 실패해도 그 부분은 이전 데이터를 그대로 쓰고 나머지는 갱신합니다. 실행 기록(Actions 로그)에 이유가 남습니다.

## 무료 한도 참고
Firebase Hosting 무료 전송량은 하루 약 360MB입니다. 첫 방문 때 데이터 수 MB를 받고 이후 1시간 동안은 다시 받지 않으므로, 소수 인원이 쓰기에는 충분합니다.
