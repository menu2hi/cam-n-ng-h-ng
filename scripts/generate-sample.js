const path = require('node:path');
const fs = require('node:fs');
const XLSX = require('xlsx');
const { db, DATA_DIR, normalizeText, upsertOrdersBatch } = require('../src/db');

const SAMPLES_DIR = path.join(__dirname, '..', 'samples');
const PRODUCTS_DIR = path.join(DATA_DIR, 'products');
fs.mkdirSync(SAMPLES_DIR, { recursive: true });
fs.mkdirSync(PRODUCTS_DIR, { recursive: true });

// 1. Generate crisp SVG product sample images so user sees rich visual cards right away
const sampleProducts = [
  {
    filename: 'sample_jean_xanh_nhat.svg',
    sku: 'MF0-20126002',
    product_name: 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
    variation: 'Xanh nhạt',
    bg1: '#38bdf8',
    bg2: '#1d4ed8',
    icon: '👖',
    label: 'JEAN MF0 20126002',
    sub: 'Màu: Xanh Nhạt'
  },
  {
    filename: 'sample_jean_xanh_dam.svg',
    sku: 'MF0-20126002',
    product_name: 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
    variation: 'Xanh đậm',
    bg1: '#1e3a8a',
    bg2: '#0f172a',
    icon: '👖',
    label: 'JEAN MF0 20126002',
    sub: 'Màu: Xanh Đậm'
  },
  {
    filename: 'sample_polo_trang_kem.svg',
    sku: 'AP-POLO-09',
    product_name: 'Áo Polo Nam Generos Cotton Cá Sấu Co Giãn AP-POLO-09',
    variation: 'Trắng kem',
    bg1: '#f59e0b',
    bg2: '#b45309',
    icon: '👕',
    label: 'POLO AP-POLO-09',
    sub: 'Màu: Trắng Kem'
  },
  {
    filename: 'sample_that_lung_den.svg',
    sku: 'TL-DA-01',
    product_name: 'Thắt Lưng Da Nam Generos Khóa Tự Động TL-DA-01',
    variation: 'Đen bản 3.5cm',
    bg1: '#10b981',
    bg2: '#047857',
    icon: 'ベルト',
    emoji: '👔',
    label: 'THẮT LƯNG TL-DA-01',
    sub: 'Đen • Bản 3.5cm'
  }
];

for (const sp of sampleProducts) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${sp.bg1}"/>
        <stop offset="100%" stop-color="${sp.bg2}"/>
      </linearGradient>
    </defs>
    <rect width="320" height="320" rx="24" fill="url(#g)"/>
    <text x="160" y="135" font-size="88" text-anchor="middle">${sp.emoji || sp.icon}</text>
    <rect x="20" y="200" width="280" height="96" rx="14" fill="rgba(15,23,42,0.78)"/>
    <text x="160" y="240" font-family="Arial, sans-serif" font-size="21" font-weight="bold" fill="#ffffff" text-anchor="middle">${sp.label}</text>
    <text x="160" y="274" font-family="Arial, sans-serif" font-size="18" font-weight="bold" fill="#fde68a" text-anchor="middle">${sp.sub}</text>
  </svg>`;
  fs.writeFileSync(path.join(PRODUCTS_DIR, sp.filename), svg, 'utf8');

  const existing = db.prepare(`SELECT id FROM products_catalog WHERE image_filename = ?`).get(sp.filename);
  if (!existing) {
    const matchKey = normalizeText(`${sp.sku} ${sp.product_name} ${sp.variation}`);
    db.prepare(`
      INSERT INTO products_catalog (sku, product_name, variation, match_key, image_filename, notes)
      VALUES (?, ?, ?, ?, ?, 'Ảnh mẫu khởi tạo sẵn')
    `).run(sp.sku, sp.product_name, sp.variation, matchKey, sp.filename);
  }
}

// 2. Generate realistic Shopee Excel export file in samples/don_hang_shopee_mau.xlsx
const excelRows = [
  {
    'Mã đơn hàng': '261220DUQJXPYH',
    'Mã vận đơn': 'SPXVN06764124278C',
    'Đơn vị vận chuyển': 'SPX Express',
    'Tên Người nhận': 'Tâmmm Tâm',
    'Ngày đặt hàng': '2026-12-20 21:34',
    'SKU sản phẩm': 'MF0-20126002',
    'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
    'Tên phân loại hàng': 'Xanh nhạt, S',
    'Số lượng': 1
  },
  {
    'Mã đơn hàng': 'c23njknmc24',
    'Mã vận đơn': 'SPXVN06889911223B',
    'Đơn vị vận chuyển': 'SPX Express',
    'Tên Người nhận': 'Nguyễn Minh Hoàng',
    'Ngày đặt hàng': '2026-12-24 09:15',
    'SKU sản phẩm': 'MF0-20126002',
    'Tên sản phẩm': 'Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động',
    'Tên phân loại hàng': 'Xanh đậm, L',
    'Số lượng': 2
  },
  {
    'Mã đơn hàng': 'c23njknmc24',
    'Mã vận đơn': 'SPXVN06889911223B',
    'Đơn vị vận chuyển': 'SPX Express',
    'Tên Người nhận': 'Nguyễn Minh Hoàng',
    'Ngày đặt hàng': '2026-12-24 09:15',
    'SKU sản phẩm': 'AP-POLO-09',
    'Tên sản phẩm': 'Áo Polo Nam Generos Cotton Cá Sấu Co Giãn AP-POLO-09',
    'Tên phân loại hàng': 'Trắng kem, L',
    'Số lượng': 1
  },
  {
    'Mã đơn hàng': 'c23njknmc24',
    'Mã vận đơn': 'SPXVN06889911223B',
    'Đơn vị vận chuyển': 'SPX Express',
    'Tên Người nhận': 'Nguyễn Minh Hoàng',
    'Ngày đặt hàng': '2026-12-24 09:15',
    'SKU sản phẩm': 'TL-DA-01',
    'Tên sản phẩm': 'Thắt Lưng Da Nam Generos Khóa Tự Động TL-DA-01',
    'Tên phân loại hàng': 'Đen bản 3.5cm',
    'Số lượng': 1
  },
  {
    'Mã đơn hàng': '261224GHN998877',
    'Mã vận đơn': 'GA987654321VN',
    'Đơn vị vận chuyển': 'GHN',
    'Tên Người nhận': 'Trần Quốc Bảo',
    'Ngày đặt hàng': '2026-12-24 10:40',
    'SKU sản phẩm': 'AP-POLO-09',
    'Tên sản phẩm': 'Áo Polo Nam Generos Cotton Cá Sấu Co Giãn AP-POLO-09',
    'Tên phân loại hàng': 'Đen tuyền, XL',
    'Số lượng': 1
  }
];

const ws = XLSX.utils.json_to_sheet(excelRows);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, 'DonHangShopee');
const sampleExcelPath = path.join(SAMPLES_DIR, 'don_hang_shopee_mau.xlsx');
XLSX.writeFile(wb, sampleExcelPath);

console.log('✅ Đã tạo file Excel mẫu tại:', sampleExcelPath);
console.log('✅ Đã nạp 4 ảnh sản phẩm mẫu vào kho ảnh!');
