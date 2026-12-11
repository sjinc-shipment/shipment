# 출하 촬영 배포 가이드

GitHub Pages의 `/shipment/`에서 `index.html`을 열면 카메라 사용 권한을 요청합니다. QR·바코드가 인식되면 자동 촬영하고 가운데 셔터로 수동 촬영할 수 있습니다. 화면의 장수는 해당 브라우저에 이 버전으로 저장한 누적 촬영 수입니다. 같은 코드는 화면에서 약 1초 이상 읽히지 않다가 다시 인식되면 새 사진으로 기록합니다. 카메라 목록, 조명, 기기 줌은 브라우저가 제공하는 기능을 따릅니다. 기기 줌을 사용할 수 없는 경우 화면과 촬영 이미지에 디지털 줌이 적용됩니다.

## 업로드 서버 설정

1. 기존 `내 드라이브 › 출하 › 출하 사진`에 파일을 만들 수 있는 사내 계정으로 Drive API 사용을 승인합니다. Google Cloud 프로젝트에서 Drive API를 활성화하고 OAuth 클라이언트를 설정합니다. `drive.file` 범위를 쓰려면 동일한 OAuth 앱에 Google Picker 등의 파일 선택을 통해 이 기존 폴더에 대한 접근을 부여해야 합니다. 사내 정책상 허용된 전용 계정에서 `drive` 범위를 승인하는 방법도 있습니다. 이 범위는 계정의 Drive 전체에 적용되므로 조직의 승인이 필요합니다. [Drive API 권한 범위](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
2. 승인된 OAuth 클라이언트와 권한으로 오프라인 액세스용 새로고침 토큰을 발급합니다. 예를 들어 Google OAuth Playground를 사용할 때는 클라이언트의 허용 리디렉션 URI에 `https://developers.google.com/oauthplayground`를 등록하고 **Use your own OAuth credentials** 및 **Offline**을 선택해 코드 교환을 완료합니다. 사내 Workspace 앱의 대상 및 권한 정책을 따릅니다. 외부 앱의 Testing 상태에서 발급된 Drive 토큰은 일반적으로 7일 후 만료됩니다. [OAuth 서버 연동](https://developers.google.com/identity/protocols/oauth2/web-server) · [토큰 발급 설정](https://developers.google.com/search-ads/reporting/concepts/oauth-playground)
3. Node.js 24 실행 환경에 아래 변수를 설정합니다. OAuth 값, 폴더 ID, 연결 키는 호스트 설정이나 비밀 관리 서비스에 입력합니다.

| 변수 | 값 |
| --- | --- |
| `DRIVE_PARENT_FOLDER_ID` | 사내 `출하 사진` 폴더 ID |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` | 승인한 서버 OAuth 클라이언트와 새로고침 토큰 |
| `APP_ORIGIN` | `https://sjinc-shipment.github.io` |
| `UPLOAD_KEY` | 기기 연결용 무작위 URL-safe 키 32–128자 |
| `UPLOAD_DB_PATH` | 영구 볼륨의 SQLite 파일 절대 경로. 예시 `/var/lib/shipment/receipts.sqlite` |
| `HOST`, `PORT` | 기본값 `127.0.0.1`, `8080`. 배포 환경의 프록시 구성에 따라 지정 |

연결 키는 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`로 생성할 수 있습니다. DB 디렉터리를 만들고 서비스 계정에 쓰기 권한을 부여합니다. 단일 업로더 인스턴스에 이 볼륨을 연결하고 SQLite 백업을 유지합니다. 기존 DB는 재시작 후에도 Drive 폴더 ID, 파일 ID, 파일명 순번과 전송 확인을 이어서 사용합니다.

```sh
node uploader/server.mjs --check-drive
node uploader/server.mjs
```

`--check-drive`는 부모 폴더를 조회하고 자식 파일을 추가할 권한이 있는지 확인합니다. 업로더 앞에 HTTPS 프록시를 구성해 `POST /api/captures`와 `OPTIONS /api/captures`를 전달하고 요청 본문을 6 MiB까지 허용합니다. `GET /healthz`는 서버 프로세스 상태를 반환합니다. 활성 촬영 기기에 HTTPS 업로드 주소 (`https://업로드호스트/api/captures`)와 연결 키를 사내 채널로 전달합니다. 카메라 화면 상단의 **Drive 연결**에서 두 값을 기기별로 한 번 입력합니다. 카메라와 기기 저장은 연결 설정 전에도 사용할 수 있습니다.

## 공개 전 확인

1. `node --test uploader/server.test.mjs`로 모의 Drive 연동을 실행합니다. 운영 자격증명을 설정한 테스트 업로더에서 승인된 테스트 사진 한 장이 올바른 폴더에 들어가는지도 확인합니다.
2. HTTPS 검증 주소에서 Android Chrome과 iPhone Safari에 카메라 권한을 허용합니다. 화면 회전, 카메라 전환, 토치·줌, QR·바코드 촬영을 확인합니다. 같은 코드를 빼고 다시 비췄을 때 같은 날짜 폴더에 `코드.jpg`, `코드-02.jpg`가 각각 생기는지 봅니다.
3. 앱을 온라인에서 처음 연 뒤, 제어 화면에서 비행기 모드로 전환하고 촬영합니다. 앱을 다시 열어 장수와 대기 건수를 확인한 후 네트워크를 켜고 전송을 확인합니다. 백그라운드 동기화는 이를 지원하는 브라우저에서 시도합니다. 다른 기기에서는 앱을 다시 열면 대기 전송을 재개합니다. 전송 확인 전까지 같은 브라우저 프로필을 사용하고 사이트 데이터를 유지합니다.
4. 사내 검증이 끝나면 승인된 변경을 GitHub Pages가 사용하는 브랜치와 루트에 반영합니다. 배포 후 기본 URL에서 카메라가 바로 열리는지 확인합니다. 앱을 업데이트할 때는 `sw.js`의 캐시 버전을 올립니다. 기존 앱 탭을 모두 닫은 뒤 다시 열면 대기 중이던 서비스 워커가 활성화됩니다.

날짜 폴더는 서울 시간 기준의 최초 촬영일로 지정합니다. Drive 파일의 설명에는 코드와 촬영 시간이 기록됩니다. 카메라가 전송을 완료하면 기기에는 장수를 표시할 기록이 남습니다. 기존 시험판에서 촬영한 사진은 브라우저에 그대로 있으며, 같은 주소와 프로필에서 기존 자동 촬영 시험판을 열어 내려받을 수 있습니다.

오프라인 인식에 사용하는 [ZXing Browser 0.1.5](https://www.npmjs.com/package/@zxing/browser/v/0.1.5) 배포본과 라이선스는 `camera/vendor/`에 포함되어 있습니다.
