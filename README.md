<p align="center">
  <img src="assets/duytai-logo-256.png" width="128" height="128" alt="Duytai Downloader Logo" />
</p>

<h1 align="center">Duytai Downloader (v7.9.7)</h1>

<p align="center">
  <b>Động cơ tăng tốc tải xuống đa nền tảng — Kiến trúc Hybrid Native có Chữ Ký Số (Code Signing) cho Windows, macOS & Android</b>
</p>

---

## ⚙️ Cấu Hình Hệ Thống & Thông Số Kỹ Thuật Theo Từng Nền Tảng

Mọi phiên bản được biên dịch native cho từng hệ điều hành, sử dụng chung hệ thuật toán lõi **Duytai Engine v7.9.7**:

| Thông Số Cấu Hình | **Windows (Desktop 64-Bit)** | **macOS (Universal App)** | **Android (Mobile Native)** |
| :--- | :--- | :--- | :--- |
| **Tệp Thực Thi / Bộ Cài** | `Duytai.exe` (`PE32+ x86_64`) / `Duytai-Setup.exe` | `Duytai.app` -> `Duytai-macOS-Universal.dmg` | `Duytai-Android.apk` (`com.doanduy.duytai`) |
| **Chữ Ký Số & Bảo Mật OS** | `asInvoker` Manifest + PipeSecurity ACL + Authenticode (CI PFX) | Hardened Runtime `codesign` + Minimal Entitlements | APK Signature Scheme **v1 + v2 + v3 + v4** + R8 Minify |
| **Ngôn Ngữ & UI Host** | C# WinForms Native UI (`HyperIDM.cs`) + Web Dashboard | Swift Cocoa AppKit + `WKWebView` (`DuytaiMac.swift`) | Kotlin Native UI + Foreground Service (`dataSync`) |
| **Kiến Trúc CPU** | x64 (64-bit Native) | Universal Binary (`arm64` Apple Silicon M1–M4 + `x86_64` Intel) | `arm64-v8a` / `armeabi-v7a` / `x86_64` |
| **Hệ Điều Hành Tối Thiểu** | Windows 10 / 11 (64-bit) | macOS 11.0 Big Sur trở lên | Android 8.0 (`API 26`) – Android 15 (`API 35`) |
| **Động Cơ Tải Đa Luồng** | Node.js Core + Go Turbo — **mặc định Auto Max** (tuỳ chọn 32/64/128) | Node.js Core + Go Turbo — **mặc định Auto Max** (tuỳ chọn 32/64/128) | Kotlin Coroutines + `FileChannel` — **mặc định 128** (tuỳ chọn 64/32) |
| **Cơ Chế Ghi Đĩa** | Sparse In-Place + Zero-Copy `writev` (`committed` offset) | Preallocated In-Place + Zero-Copy `writev` (`committed` offset) | `RandomAccessFile.setLength()` + Seekable `FileChannel` |
| **Bộ Đệm Coalescing** | Tự động **512 KB → 1 MB → 2 MB** theo tốc độ / độ trễ ghi | Tự động **512 KB → 1 MB → 2 MB** theo tốc độ / độ trễ ghi | Read buffer `128 KB` + tối đa **3 job tải song song** (`Semaphore(3)`) |
| **Lưu Trữ & Phân Loại** | `%USERPROFILE%\Downloads\Duytai\<Category>` | `~/Downloads/Duytai/<Category>` | `MediaStore.Downloads` (`Download/Duytai/<Category>`) |
| **Cổng Điều Khiển Local** | `127.0.0.1:17890` (`X-Duytai-Token` + Host/Origin Guard) | `127.0.0.1:17890` (`X-Duytai-Token` + Host/Origin Guard) | Nội bộ qua Android Service Binder |
| **Giới Hạn RAM Engine** | `--max-old-space-size=384` MB + Win32 JobObject | `--max-old-space-size=384` MB + Signal Trap | Heap Android ART tự quản + Partial WakeLock |

---

## 🧠 Kiến Trúc Động Cơ Cốt Lõi (Duytai Core v7.9.7)

1. **Wave-0 Parallel Segment & Dynamic Work-Stealing**:
   - Chia tệp thành tối đa **64 hoặc 128 phân đoạn** ngay sau bước `HEAD` / `Range: bytes=0-0`.
   - **Auto Max** bắt đầu với tối đa 4 kết nối và tăng khi tốc độ thực đo còn cải thiện. Chế độ này giảm số kết nối khi đã chạm trần và tạm dừng thăm dò khi máy chủ báo quá tải. Nếu máy chủ không hỗ trợ tải theo byte range, chương trình dùng một kết nối. Có thể chọn số kết nối cố định.
   - Trên desktop, Auto Max ghi nhớ số kết nối từng tăng tốc độ theo máy chủ và mạng đã đo. Hồ sơ có hiệu lực 24 giờ, khởi đầu tối đa 32 kết nối và bị bỏ khi máy chủ báo quá tải.
   - Khi một luồng hoàn thành sớm, hệ thống tự động chia đôi phần còn lại của phân đoạn lớn nhất (`_tryStealFromLargestSegment`) để không bị nghẽn đơn luồng ở cuối tệp.
2. **Google "The Tail at Scale" Hedged Racing**:
   - Tự động phát hiện phân đoạn bị treo (`> 900 ms` không nhận dữ liệu) hoặc chạy chậm ở đuôi tệp, phóng luồng đua dự phòng sang IP biên khác; bên nào nhận dữ liệu hợp lệ trước sẽ chiếm quyền ghi nguyên tử.
3. **AIMD Congestion Control (HTTP `429` / `503` Recovery)**:
   - Tự động giảm một nửa số kết nối khi máy chủ phản hồi giới hạn tốc độ (`Retry-After` / TCP Reset) và phục hồi tăng dần (`+2` luồng sau mỗi 4 phân đoạn hoàn tất / mỗi 5s sạch).
4. **Multi-IP DNS Pool & EWMA Edge PoP Scoring**:
   - Phân giải toàn bộ danh sách IP của CDN, chấm điểm độ trễ theo hàm mũ EWMA và tự động cách ly IP lỗi trong `15s`.
5. **Khôi Phục & Xác Thực Toàn Vẹn**:
   - Nhật ký trạng thái `.hyper.json` cho phép Tạm dừng / Tiếp tục giữ nguyên từng byte đã ghi.
   - Tự động tính mã băm **SHA-256**, hỗ trợ giải mã trực tiếp liên kết `ipsw.me` qua Apple IPSW API v4.

### Feature matrix nhanh

| Tính năng | Windows / macOS | Android |
| :--- | :---: | :---: |
| Multi-segment 32/64/128 | ✅ | ✅ |
| Native Go Turbo data-plane | ✅ | — (Kotlin engine) |
| Work-stealing + hedged tail | ✅ | ✅ |
| AIMD 429/503 | ✅ | ✅ |
| IPSW API resolve | ✅ | ✅ |
| HLS / YouTube / yt-dlp / FFmpeg | ✅ | ❌ (chưa port) |
| Browser extension intercept | ✅ | Web Sniffer nội bộ |

---

## 🌐 Tiện Ích Trình Duyệt & Phân Loại Định Dạng

- **Extension Manifest V3 (`extension/`)**:
  - Mã cố định: `knpgakkbngbpcijjehpjflnflccdlaon` (hỗ trợ Google Chrome, Microsoft Edge, Cốc Cốc, Brave, Vivaldi, Arc và Firefox).
  - Giao tiếp qua **Native Messaging (`com.duytai.idm`)** bảo vệ bằng Origin Whitelist (`127.0.0.1`, `localhost`, `chrome-extension://`, `moz-extension://`).
  - Bắt liên kết ngay ở pha tiền tải (`document_start` Pre-Click + `downloads.onCreated` + Closed Shadow DOM Widget), không để trình duyệt tạo tệp rác "Đã hủy".
- **Hỗ trợ >60 định dạng tệp & Phân loại tự động**:
  - `Firmware_ISO`: `.ipsw`, `.iso`, `.img`, `.bin`, `.dmg`, `.pkg`, `.msu`
  - `Compressed`: `.zip`, `.rar`, `.7z`, `.gz`, `.gzip`, `.bz2`, `.tar`, `.z`, `.arj`, `.lzh`, `.ace`, `.sea`, `.sit`, `.sitx`, `.xz`, `.zst`, `.r0*`, `.r1*`
  - `Programs`: `.exe`, `.msi`, `.apk`, `.xapk`, `.obb`, `.deb`, `.rpm`
  - `Video`: `.mp4`, `.mkv`, `.avi`, `.mov`, `.wmv`, `.m4v`, `.mpg`, `.mpeg`, `.mpe`, `.3gp`, `.asf`, `.ogv`, `.rm`, `.rmvb`, `.qt`, `.webm`
  - `Music`: `.mp3`, `.aac`, `.m4a`, `.wav`, `.wma`, `.ogg`, `.aif`, `.mpa`, `.ra`, `.flac`, `.plj`
  - `Documents`: `.pdf`, `.ppt`, `.pptx`, `.pps`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.tif`, `.tiff`, `.epub`

---

## 📦 Hướng Dẫn Cài Đặt

### 1. Windows 10 / 11 (64-Bit)

| File | Dùng khi nào |
| :--- | :--- |
| **`Duytai-Setup.exe`** (khuyên dùng) | Cài đầy đủ: `%LOCALAPPDATA%\Programs\Duytai`, Native Messaging, `duytai://`, PATH/`duytai-cli`, shortcut, tray, folder extension |
| **`Duytai.exe`** (portable) | Chỉ chạy GUI nhanh — **không** đăng ký native host / PATH / extension. Muốn bắt link trình duyệt → dùng Setup |

- Tải **`Duytai-Setup.exe`** từ [Releases](https://github.com/Doanduy09/DuyTai/releases) và chạy trực tiếp.
- Sau Setup, mở `CAI-EXTENSION.txt` trong thư mục cài (hoặc làm theo bước dưới) để nạp extension.
- **Cài extension (1 lần):** `chrome://extensions` → bật Developer mode → **Load unpacked** → chọn `%LOCALAPPDATA%\Programs\Duytai\extension` (Setup đã copy path vào Clipboard).
- **Lệnh CLI nhanh** (mặc định Auto Max, có thể chọn 128 kết nối cố định).
  ```powershell
  duytai-cli "https://example.com/file.zip"
  duytai-cli "https://example.com/file.zip" auto
  duytai-cli "https://example.com/file.zip" 128
  duytai-cli "https://example.com/file.zip" 64
  ```
- *(Yêu cầu Node.js >=22.5.0; trình cài đặt tự động cài Node.js LTS nếu máy chưa có).*

### 2. MacBook (macOS Apple Silicon & Intel)
- Tải **Duytai-macOS-Universal.dmg** từ [bản macOS v7.9.4](https://github.com/Doanduy09/DuyTai/releases/tag/v7.9.4), kéo `Duytai.app` vào `/Applications`.
- Chạy script cấu hình trình duyệt & tự khởi động:
  ```bash
  bash /Applications/Duytai.app/Contents/Resources/Install-Duytai-macOS.sh
  ```
- *(Yêu cầu máy Mac đã cài Node.js >=22.5.0 via Homebrew `brew install node` hoặc `nodejs.org`).*

### 3. Android (8.0 – 15)
- Tải **Duytai-Android.apk** từ [bản Android v7.9.4](https://github.com/Doanduy09/DuyTai/releases/tag/v7.9.4) và cài đặt trực tiếp.
- Hỗ trợ dán link, nhận link qua menu **Chia sẻ (Share Sheet)** hoặc liên kết `duytai://`, trình duyệt bắt link nội bộ (**Web Sniffer**), chọn nhiều tệp để xóa hàng loạt và thông báo tiến trình chạy nền ổn định.
- Bản release gắn tag cần keystore cố định (xem `docs/android-release-keystore.md`) để cập nhật APK không bị “chữ ký khác”.

### Dev: build Native Go Turbo (bắt buộc cho `npm test` đầy đủ)

```bash
mkdir -p bin
(cd native/duytai-turbo && go test ./... && CGO_ENABLED=0 go build -o ../../bin/duytai-turbo .)
npm test
```

### Chạy thử từ mã nguồn trên Windows

Giải nén bản thử nghiệm có Go Turbo, mở PowerShell trong thư mục chứa `package.json` và chạy `npm start` với Node.js 22.5 trở lên. Mở địa chỉ mà máy chủ in ra trong PowerShell.

### Khôi phục khi mạng gián đoạn

Bản desktop tự thử lại lỗi kết nối tạm thời với thời gian chờ tăng dần. Nếu đã tải một phần, nguồn phải còn hỗ trợ Range, khớp kích thước và ETag mạnh trước khi tự nối tiếp. Khi mở lại ứng dụng, các lượt tải đang chạy lúc chương trình dừng được kiểm tra và tải tiếp nếu nhật ký trên đĩa còn hợp lệ. Nút **Tạm dừng** dừng cả lượt tự thử lại.

### Tiện ích tải trên desktop

- Trong danh sách tải của ứng dụng Windows, giữ chuột trái trên dòng rồi kéo lên hoặc xuống để chọn nhiều tệp. Anh cũng có thể bắt đầu kéo từ khoảng trống bên dưới danh sách. Giữ Ctrl khi kéo để thêm vào các mục đã chọn.
- Hộp thoại thêm URL hiển thị tên, kích thước, khả năng tải tiếp và dung lượng còn trống trên ổ đích khi đo được. Chọn dùng lại tệp đã tải nếu cung cấp SHA-256 để DuyTai kiểm tra lại tệp cũ trước khi mở.
- **Ưu tiên tải** chia thêm kết nối cho lượt Auto Max cùng máy chủ. Các lượt cùng nguồn chia sẻ thời gian chờ khi máy chủ trả HTTP 429 hoặc 503.
- Lỗi ổ đĩa tạm thời chuyển lượt tải sang chờ. DuyTai kiểm tra ổ, dữ liệu đã ghi và nguồn trước khi thử lại.
- **Xuất báo cáo** trong hộp tiến trình lưu tốc độ, số lần lỗi dẫn tới thử lại, engine, kết nối và tình trạng xác minh. Báo cáo không chứa URL, header xác thực, tên hoặc đường dẫn tệp.

### Gói tải theo dự án

Dán gói JSON vào hộp tải hàng loạt. Tệp lưu vào thư mục mang tên gói trong thư mục tải mặc định. Trường SHA-256 là tùy chọn và nhận 64 ký tự hex.

```json
{"version":1,"name":"Cuu ho OpenWrt","files":[{"url":"https://example.com/firmware.bin","fileName":"firmware.bin"}]}
```


### Kiểm tra link, tải nền và sửa tệp theo khối

- Trong hộp **Tải hàng loạt**, chọn **Kiểm tra link** để xem tên, kích thước, hỗ trợ Range và trạng thái của tối đa 24 link. Chỉ mục được chọn mới vào hàng đợi. Nguồn yêu cầu đăng nhập có thể cần mở tới trình duyệt để lấy link phù hợp.
- Nút **Tải nền** trên thanh trạng thái áp trần 1 MiB/s, hoặc mức thấp hơn nếu đã đặt. Tắt chế độ này để khôi phục mức giới hạn đã chọn trước đó. Chế độ tải nền có hiệu lực trong phiên đang chạy.
- Công cụ sửa tệp nhận bản kê JSON SHA-256 theo khối. Nếu có một bản gốc đáng tin cậy, tạo bản kê từ tệp đó rồi dùng để sửa bản tải lỗi.

```powershell
node cli.js repair-manifest ".\ban-dung.iso" ".\iso.repair.json" "https://mirror.example.com/ban-dung.iso"
node cli.js repair ".\ban-loi.iso" ".\iso.repair.json" ".\ban-da-sua.iso"
```

Mirror phải là nguồn công khai có hỗ trợ HTTP Range. DuyTai giữ tệp gốc và chỉ công bố bản đã sửa sau khi kiểm tra SHA-256 toàn tệp. Thư mục đầu ra cần hỗ trợ hard link (ví dụ NTFS). Chỉ dùng bản kê từ nguồn đáng tin cậy. Lệnh in số byte tái sử dụng và số byte tải mới đã xác minh.


### Đo tốc độ Auto Max

Chạy `node scripts/bench-auto.mjs` để so sánh Auto Max với cấu hình 4 và 128 kết nối cố định trên máy chủ thử nghiệm nội bộ. Đặt `BENCH_ENGINE=go` để đo Go Turbo sau khi build binary. Trên Windows có thể đặt thêm `BENCH_IDM_EXE` trỏ tới `IDMan.exe` để đo IDM trên cùng nguồn. `BENCH_ROUNDS` đặt số lượt, `BENCH_MIB` đặt cỡ tệp và `BENCH_WARM_START=16` mô phỏng một hồ sơ đã học 16 kết nối. Báo cáo ghi tốc độ trung bình, số kết nối hoạt động cao nhất, lượng dữ liệu gửi qua kết nối dự phòng và kiểm tra SHA-256 của tệp. Tốc độ thực tế còn phụ thuộc vào nguồn tải, đường truyền và ổ ghi.
