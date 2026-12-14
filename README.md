# rononcrypto-data

Bot quét dữ liệu công khai của Hyperliquid cho [bản đồ thanh lý của RonOnCrypto](https://rononcrypto.com/du-lieu/ban-do-thanh-ly/).

- `scripts/snapshot-liq.mjs`: đọc leaderboard công khai, lấy vị thế BTC và ETH của các ví có tài sản trên 100.000 USD, gom khối lượng theo mức giá thanh lý.
- Mỗi giờ quét mọi ví đang có vị thế cùng một phần tư số ví còn lại, xoay vòng 4 phần. Ví mới mở vị thế được ghi nhận trong tối đa 4 giờ.
- Kết quả ghi sang kho site. Bản công khai của `liq.json` (mọi mức, số vị thế mỗi mức) nằm ở nhánh `data`, dùng cho liqleve.com. Cách dựng số liệu: https://rononcrypto.com/du-lieu/phuong-phap/

Dữ liệu chỉ để tham khảo, không phải lời khuyên đầu tư.
