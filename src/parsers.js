const XLSX = require('xlsx');
const pdfParse = require('pdf-parse');

/**
 * Normalize header string for flexible matching across Shopee / TikTok / KiotViet / Haravan / Custom Excel
 */
function normHeader(h) {
  return String(h || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const HEADER_ALIASES = {
  order_code: [
    'madonhang', 'orderid', 'ordercode', 'masodonhang', 'madon', 'sohd', 'mahoadon', 'ordernumber', 'ordersn'
  ],
  tracking_code: [
    'mavandon', 'trackingnumber', 'trackingid', 'trackingcode', 'mavanchuyen', 'mabuugui', 'waybill', 'awb', 'trackingno'
  ],
  product_name: [
    'tensanpham', 'productname', 'tenhang', 'tenhanghoa', 'sanpham', 'itemname', 'title', 'noidunghang'
  ],
  variation: [
    'tenphanloaihang', 'phanloaihang', 'phanloai', 'variation', 'variationname', 'variant', 'mausacsize', 'thuoctinh', 'kieuloai'
  ],
  quantity: [
    'soluong', 'quantity', 'qty', 'sl', 'soluongsanpham'
  ],
  sku: [
    'skuphanloaihang', 'skuphanloai', 'variationsku', 'sellersku', 'skusanpham', 'sku', 'mahang', 'masanpham', 'itemcode', 'barcode'
  ],
  parent_sku: [
    'skusanpham', 'parentsku', 'modelsku', 'manhomhang'
  ],
  carrier: [
    'donvivanchuyen', 'nhavanchuyen', 'shippingprovider', 'carrier', 'dvvc', 'hinhthucgiaohang'
  ],
  customer_name: [
    'tennguoinhan', 'nguoimua', 'tenkhachhang', 'recipientname', 'buyerusername', 'customername', 'khachhang'
  ],
  order_date: [
    'ngaydathang', 'thoigiandathang', 'createdtime', 'orderdate', 'ngaytao'
  ],
  order_status: [
    'trangthaidonhang', 'orderstatus', 'trangthai'
  ],
  buyer_note: [
    'nhanxettunguoimua', 'luuytunguoimua', 'ghichu', 'ghichudonhang', 'ghichukhachhang', 'buyermessage', 'buyernote', 'sellernote', 'loinhan'
  ]
};

function detectColumnMapping(headers) {
  const mapping = {};
  const normalizedHeaders = headers.map((h) => ({ raw: h, norm: normHeader(h) }));

  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    // 1. Exact alias match in priority order
    for (const alias of aliases) {
      const found = normalizedHeaders.find((h) => h.norm === alias);
      if (found) {
        mapping[field] = found.raw;
        break;
      }
    }
    // 2. Partial contains match if not found
    if (!mapping[field]) {
      for (const alias of aliases) {
        if (alias.length < 4) continue;
        const found = normalizedHeaders.find((h) => h.norm.includes(alias));
        if (found) {
          mapping[field] = found.raw;
          break;
        }
      }
    }
  }
  return mapping;
}

/**
 * Parse Shopee "Thông tin sản phẩm" combined cell if user exported single-row-per-order format
 * e.g. "[1] Tên sản phẩm: ...; Tên phân loại hàng: ...; Số lượng: 2; SKU: ..."
 */
function parseCombinedProductCell(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const nameMatch = line.match(/Tên sản phẩm:\s*([^;]+)/i);
    if (nameMatch) {
      const varMatch = line.match(/Tên phân loại(?:\s*hàng)?:\s*([^;]+)/i);
      const qtyMatch = line.match(/Số lượng:\s*(\d+)/i);
      const skuMatch = line.match(/SKU(?:\s*phân loại)?:\s*([^;]+)/i);
      items.push({
        product_name: nameMatch[1].trim(),
        variation: varMatch ? varMatch[1].trim() : '',
        quantity: qtyMatch ? Number(qtyMatch[1]) : 1,
        sku: skuMatch ? skuMatch[1].trim() : ''
      });
    }
  }
  return items;
}

/**
 * Parse Excel (.xlsx, .xls, .csv) file buffer into structured orders array
 */
function parseExcelOrders(buffer, customMapping = null) {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('File Excel không có sheet dữ liệu nào.');
  }
  const sheet = workbook.Sheets[sheetName];

  // Find the header row (some exports like TikTok/KiotViet have 1-2 description rows on top)
  const rawRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  if (rawRows.length === 0) {
    throw new Error('File Excel trống.');
  }

  let headerRowIndex = 0;
  let bestMatchCount = 0;
  for (let i = 0; i < Math.min(10, rawRows.length); i++) {
    const row = rawRows[i].map((c) => String(c || '').trim());
    const testMap = detectColumnMapping(row);
    const score = Object.keys(testMap).length;
    if (score > bestMatchCount) {
      bestMatchCount = score;
      headerRowIndex = i;
    }
  }

  // Handle TikTok Shop second-row description row right underneath header row
  const headers = rawRows[headerRowIndex].map((c, idx) => String(c || '').trim() || `Col_${idx}`);
  const mapping = customMapping || detectColumnMapping(headers);

  // Also check combined product info column ("Thông tin sản phẩm")
  const combinedCol = headers.find((h) => normHeader(h).includes('thongtinsanpham'));

  if (!mapping.order_code && !mapping.tracking_code) {
    return {
      needsMapping: true,
      headers,
      detectedMapping: mapping,
      sampleRows: rawRows.slice(headerRowIndex + 1, headerRowIndex + 4),
      orders: []
    };
  }

  const ordersMap = new Map();

  for (let r = headerRowIndex + 1; r < rawRows.length; r++) {
    const rowArr = rawRows[r];
    if (!rowArr || rowArr.every((cell) => String(cell || '').trim() === '')) continue;

    const row = {};
    for (let c = 0; c < headers.length; c++) {
      row[headers[c]] = rowArr[c];
    }

    let orderCode = mapping.order_code ? String(row[mapping.order_code] || '').trim() : '';
    let trackingCode = mapping.tracking_code ? String(row[mapping.tracking_code] || '').trim() : '';

    // Skip TikTok Shop description sub-header row (where Order ID column contains helper explanation text)
    if (orderCode.length > 40 || normHeader(orderCode).includes('platformunique')) continue;

    // Flag cancelled orders instead of silently dropping them so scanning a printed cancelled label triggers an alarm!
    let isCancelled = false;
    if (mapping.order_status) {
      const st = normHeader(row[mapping.order_status]);
      if (st === 'dahuy' || st === 'cancelled' || st === 'canceled' || st.includes('dahuy') || st.includes('yeucauhuy')) {
        isCancelled = true;
      }
    }

    if (!orderCode && !trackingCode) continue;
    if (!orderCode) orderCode = trackingCode;

    const key = orderCode.toUpperCase();
    const rowBuyerNote = mapping.buyer_note ? String(row[mapping.buyer_note] || '').trim() : '';

    if (!ordersMap.has(key)) {
      let orderDateStr = '';
      if (mapping.order_date && row[mapping.order_date]) {
        const val = row[mapping.order_date];
        orderDateStr = val instanceof Date ? val.toISOString().slice(0, 16).replace('T', ' ') : String(val).trim();
      }
      ordersMap.set(key, {
        order_code: orderCode,
        tracking_code: trackingCode,
        carrier: mapping.carrier ? String(row[mapping.carrier] || '').trim() : '',
        customer_name: mapping.customer_name ? String(row[mapping.customer_name] || '').trim() : '',
        order_date: orderDateStr,
        buyer_note: rowBuyerNote,
        is_cancelled: isCancelled,
        items: []
      });
    } else {
      const existingOrd = ordersMap.get(key);
      if (trackingCode && !existingOrd.tracking_code) existingOrd.tracking_code = trackingCode;
      if (rowBuyerNote && !existingOrd.buyer_note) existingOrd.buyer_note = rowBuyerNote;
      if (isCancelled) existingOrd.is_cancelled = true;
    }

    const orderObj = ordersMap.get(key);

    if (mapping.product_name && String(row[mapping.product_name] || '').trim()) {
      const prodName = String(row[mapping.product_name] || '').trim();
      const variation = mapping.variation ? String(row[mapping.variation] || '').trim() : '';
      const rawQty = mapping.quantity ? row[mapping.quantity] : 1;
      const qty = Math.max(1, parseInt(String(rawQty).replace(/[^\d]/g, ''), 10) || 1);
      const sku = mapping.sku ? String(row[mapping.sku] || '').trim() : '';
      const parentSku = mapping.parent_sku ? String(row[mapping.parent_sku] || '').trim() : '';

      orderObj.items.push({
        parent_sku: parentSku,
        sku: sku || parentSku,
        product_name: prodName,
        variation,
        quantity: qty
      });
    } else if (combinedCol && row[combinedCol]) {
      const parsedCombined = parseCombinedProductCell(row[combinedCol]);
      orderObj.items.push(...parsedCombined);
    }
  }

  return {
    needsMapping: false,
    headers,
    detectedMapping: mapping,
    orders: Array.from(ordersMap.values())
  };
}

/**
 * Parse Shopee Thermal Label PDF (e.g. SPX Express / GHN / GHTK / J&T Shopee A6 thermal PDF)
 * Calibrated directly on Shopee SPX thermal label format:
 * - Mã vận đơn: SPXVN06764124278C
 * - Mã đơn hàng: 261220DUQJXPYH
 * - Nội dung hàng (Tổng SL sản phẩm: 1)
 * - 1. Generos Quần Jean nam Form Regular Ống Đứng MF0 20126002 Basic Trẻ trung Năng động, Xanh nhạt,S, SL: 1
 */
async function parseThermalPdfOrders(buffer) {
  const pages = [];
  await pdfParse(buffer, {
    pagerender: async function (pageData) {
      const textContent = await pageData.getTextContent();
      // Sort items top-to-bottom, left-to-right for accurate line reconstruction
      const items = textContent.items.map((it) => ({
        str: it.str,
        x: it.transform[4],
        y: it.transform[5]
      }));
      items.sort((a, b) => {
        if (Math.abs(b.y - a.y) > 4) return b.y - a.y;
        return a.x - b.x;
      });
      const lines = [];
      let currentY = null;
      let currentLine = [];
      for (const it of items) {
        if (currentY === null || Math.abs(currentY - it.y) <= 4) {
          currentLine.push(it.str);
          if (currentY === null) currentY = it.y;
        } else {
          lines.push(currentLine.join(' ').replace(/\s+/g, ' ').trim());
          currentLine = [it.str];
          currentY = it.y;
        }
      }
      if (currentLine.length > 0) {
        lines.push(currentLine.join(' ').replace(/\s+/g, ' ').trim());
      }
      const pageText = lines.filter(Boolean).join('\n');
      pages.push(pageText);
      return pageText;
    }
  });

  const orders = [];

  for (const pageText of pages) {
    // Extract tracking code & order code
    const trackingMatch =
      pageText.match(/Mã vận đơn:\s*([A-Z0-9_-]{8,30})/i) ||
      pageText.match(/\b(SPXVN[A-Z0-9]{8,20}|GA[A-Z0-9]{6,18}|84\d{9,15}|VN\d{9,15}[A-Z]?)\b/);

    const orderMatch =
      pageText.match(/Mã đơn hàng:\s*([A-Z0-9_-]{8,25})/i) ||
      pageText.match(/\b(2[4-9]\d{4}[A-Z0-9]{8})\b/);

    const trackingCode = trackingMatch ? trackingMatch[1].trim() : '';
    const orderCode = orderMatch ? orderMatch[1].trim() : trackingCode;
    if (!orderCode && !trackingCode) continue;

    let carrier = '';
    if (/SPX/i.test(pageText) || /^SPXVN/i.test(trackingCode)) carrier = 'SPX Express';
    else if (/GHN|Giao Hàng Nhanh/i.test(pageText)) carrier = 'GHN';
    else if (/J&T/i.test(pageText)) carrier = 'J&T Express';
    else if (/GHTK/i.test(pageText)) carrier = 'GHTK';
    else if (/Viettel/i.test(pageText)) carrier = 'Viettel Post';

    const dateMatch = pageText.match(/(\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2})/);
    const orderDate = dateMatch ? dateMatch[1] : '';

    // Extract product section between "Nội dung hàng" and "Người gửi phải cam kết" / "Tiền thu Người nhận" / "Khối lượng"
    const items = [];
    const contentSectionMatch = pageText.match(
      /Nội dung hàng[^\n]*\n([\s\S]*?)(?=Người gửi phải cam kết|Tiền thu Người nhận|Khối lượng tối đa|Chữ ký người nhận|$)/i
    );

    if (contentSectionMatch) {
      const rawBlock = contentSectionMatch[1]
        // Filter out sorting hub codes that might appear horizontally aligned on the right (like HN-20-55-LB03-N or Ngày đặt hàng)
        .split('\n')
        .filter((line) => !/^(Ngày đặt hàng|\d{2}-\d{2}-\d{4}|\d{2}:\d{2}|[A-Z]{2,3}-\d{2}-\d{2}|LB\d{2}-[A-Z])/i.test(line.trim()))
        .join(' ');

      // Split numbered items: "1. ... SL: 1 2. ... SL: 2"
      const itemChunks = rawBlock.split(/(?:^|\s)(?=\d+\.\s+)/).map((s) => s.trim()).filter(Boolean);

      for (const chunk of itemChunks) {
        const cleaned = chunk.replace(/^\d+\.\s*/, '').trim();
        if (!cleaned) continue;

        // Pattern: "<Product Name>, <Variation>, SL: <Qty>"
        const slMatch = cleaned.match(/,\s*SL:\s*(\d+)\s*$/i) || cleaned.match(/\bSL:\s*(\d+)/i);
        const quantity = slMatch ? parseInt(slMatch[1], 10) || 1 : 1;
        const withoutSl = cleaned.replace(/,?\s*SL:\s*\d+.*$/i, '').trim();

        // In Shopee thermal labels, variation follows the last comma(s): e.g. "... Năng động, Xanh nhạt,S"
        let productName = withoutSl;
        let variation = '';
        const commaParts = withoutSl.split(',').map((s) => s.trim()).filter(Boolean);
        if (commaParts.length >= 3) {
          // Last 2 parts are typically Color, Size (if last part is short size token)
          const last = commaParts[commaParts.length - 1];
          if (last.length <= 12) {
            variation = commaParts.slice(-2).join(', ');
            productName = commaParts.slice(0, -2).join(', ');
          } else {
            variation = last;
            productName = commaParts.slice(0, -1).join(', ');
          }
        } else if (commaParts.length === 2) {
          variation = commaParts[1];
          productName = commaParts[0];
        }

        items.push({
          sku: '',
          product_name: productName,
          variation,
          quantity
        });
      }
    }

    orders.push({
      order_code: orderCode,
      tracking_code: trackingCode,
      carrier,
      customer_name: '',
      order_date: orderDate,
      items
    });
  }

  return orders;
}

module.exports = {
  parseExcelOrders,
  parseThermalPdfOrders
};
