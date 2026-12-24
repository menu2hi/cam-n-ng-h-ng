# 📦 Packing Video Station — Hệ Thống Quay & Đối Soát Video Đóng Hàng

Công cụ chạy local trên **máy Mac** (và **Windows**) giúp quay video đóng hàng liên tục cả ca, tự nhận diện mã QR/Barcode trên phiếu in nhiệt qua Camera điện thoại, hiển thị to rõ sản phẩm + hình ảnh để chống đóng sai/thiếu hàng, và tra cứu / cắt riêng clip `.mp4` từng đơn trong 1 giây.

---

## 🚀 Cài Đặt & Chạy Trên Máy Mac (1 Lần Duy Nhất)

1. Mở **Terminal** trên máy Mac và cài `Node.js (v22+)` cùng `FFmpeg` (nếu chưa có):
   ```bash
   brew install node ffmpeg
   ```
2. Copy thư mục `packing-video-station` này sang máy Mac.
3. Cấp quyền chạy 1 lần cho file khởi động nhanh (hoặc chạy trực tiếp bằng `npm start`):
   ```bash
   cd packing-video-station
   chmod +x start-mac.command
   ./start-mac.command
   ```
   *(Từ lần sau, bạn chỉ cần **nháy đúp vào file `start-mac.command`** ngoài Finder là ứng dụng tự chạy và tự mở trình duyệt tại `http://localhost:3456`!)*

> **Trên Windows**: Nháy đúp vào file `start-windows.bat` hoặc chạy `npm start`.

---

## 📱 Cách Kết Nối Điện Thoại (Vivo X200 Pro / iPhone 7 Plus) Làm Camera

1. Cài ứng dụng miễn phí **Camo Studio** (hoặc **DroidCam OBS**) lên máy Mac và cài app **Camo / DroidCam** tương ứng lên điện thoại.
2. Cắm **cáp USB** từ điện thoại vào máy Mac (vừa truyền hình ảnh mượt không trễ, vừa sạc pin suốt ca đóng hàng).
3. Mở giao diện `http://localhost:3456` -> ở mục **Camera Bàn Đóng Hàng**, chọn `Camo` hoặc `DroidCam`.

---

## ⚡ Quy Trình Vận Hành Hàng Ngày

1. **Đầu ca**: Vào tab **Nhập Đơn & Kho Ảnh** -> kéo thả file **Excel đơn hàng** xuất từ Shopee / TikTok / KiotViet (hoặc file PDF phiếu in nhiệt Shopee SPX).
   - Món nào chưa có ảnh sẽ hiện ngay ở mục *"Sản phẩm trong đơn hôm nay"* -> bạn chỉ cần copy ảnh trên Shopee rồi nhấn **`Cmd+V` (`Ctrl+V`)** để dán ảnh một lần duy nhất!
2. **Đóng hàng**: Sang tab **Bàn Đóng Hàng** -> bấm **`🔴 BẮT ĐẦU CA QUAY LIÊN TỤC`**.
   - Cầm tờ phiếu in nhiệt mới đặt ngửa dưới camera ~1 giây -> App kêu **"TÍT!"**, tự chốt mốc kết thúc của đơn trước, mở mốc bắt đầu của đơn mới và hiển thị **Ảnh sản phẩm + Màu/Size + Số lượng (cảnh báo nổi bật nếu SL >= 2)**.
   - Nếu phiếu bị nhăn/mờ: gõ **4–5 ký tự cuối** của mã đơn vào ô tìm nhanh rồi nhấn `Enter` (hoặc bấm `F4` chuyển đơn tiếp theo, `F3` chụp ảnh kiện hàng, `F2` kết thúc đơn cuối ca).
3. **Tính năng Pro thực chiến (Học hỏi từ PackingProof, Pack Cam, Ecombox & Ship Xanh)**:
   - **🛡️ Đóng dấu Watermark bằng chứng (`FFmpeg`)**: Khi xuất clip `.mp4`, tự đóng dấu khung đen mờ góc trên gồm `[BẰNG CHỨNG ĐÓNG HÀNG / KHUI HÀNG HOÀN] Tên Shop | Mã vận đơn | Mã đơn | Thời gian quay | Nhân viên | Tổng SL` + đồng hồ chạy giây chống chối cãi khi khiếu nại sàn.
   - **⛔ Chặn đơn khách hủy sau khi in phiếu & ⚠️ Chống đóng trùng 2 lần**: Phát còi cảnh báo lỗi + đọc giọng nói Tiếng Việt và khóa màn hình xác nhận nếu quét nhầm đơn đã đóng rồi hoặc đơn đã hủy trên sàn.
   - **↩️ Chế độ kép `Đóng hàng đi` / `Khui hàng hoàn`**: Quay đối soát cả lúc đóng gửi đi lẫn lúc bóc hàng hoàn về trên cùng 1 mã vận đơn.
   - **📸 Tự động chụp ảnh đối soát kiện hàng (`.jpg`)** mỗi khi xong đơn + **🖨 Thẻ QR Không Chạm** (`PACKSTATION:FINISH` & `PACKSTATION:SNAPSHOT` in dán góc bàn để giơ kết thúc đơn mà không cần chạm bàn phím/chuột) + **📊 Thống kê tốc độ & hiệu suất nhân viên trực ca**.
4. **Khi khách khiếu nại / cần tìm video**: Sang tab **Tra Cứu Video** -> gõ mã đơn hoặc mã vận đơn -> Video tự động **tua thẳng đến đúng giây bắt đầu đóng đơn đó**, hiển thị kèm ảnh chụp kiện `.jpg` và nút **`✂️ Xuất Clip Đơn Này (.mp4)`** có Watermark!
5. **Lưu trữ 30 ngày**: Video lưu tại `storage/videos/` và tự động dọn các file cũ quá **30 ngày** (có thể tùy chỉnh số ngày tại tab *Lưu Trữ & Hướng Dẫn*).
