
const express = require('express');
const mysql = require('mysql2/promise');
const path = require('path');

const app = express();
const PORT = 3000;

app.use(express.json());
// 変更前
app.use(express.static(__dirname));
// 変更後（publicフォルダの中を読み込む設定に戻す）
//app.use(express.static(path.join(__dirname, 'public')));

const dbConfig = {
  host: 'mysql-ckg2026-ckg-6be6.d.aivencloud.com',
  port: 24737,
  user: 'ckg',
  password: 'AVNS_oXMM59NnvwuBrRuGPpi',
  database: 'defaultdb',
  dateStrings: true, // ★この1行を追加（DATE型を yyyy-mm-dd の文字列としてそのまま取得する）
  ssl: {
    rejectUnauthorized: false
  }
};

// 1. 検索API
app.get('/api/search', async (req, res) => {
  const keyword = req.query.q || '';
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    const sql = 'SELECT * FROM TBL24XXX WHERE gno LIKE ? LIMIT 50';
    const [rows] = await connection.execute(sql, [`%${keyword}%`]);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 2. 新規追加（INSERT）API
app.post('/api/insert', async (req, res) => {
  const newData = req.body;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    
    const keys = Object.keys(newData);
    if (keys.length === 0) {
      return res.status(400).json({ error: '登録するデータがありません' });
    }

    // カラム名とプレースホルダ（?）を動的に生成
    const columns = keys.map(k => `\`${k}\``).join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    const values = keys.map(k => newData[k] === '' ? null : newData[k]);

    const sql = `INSERT INTO TBL24XXX (${columns}) VALUES (${placeholders})`;
    await connection.execute(sql, values);

    res.json({ message: '新規データを登録しました' });
  } catch (error) {
    console.error('Insert Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 3. 更新API
app.put('/api/update', async (req, res) => {
  const { gno, updates } = req.body;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    
    const keys = Object.keys(updates).filter(k => k !== 'gno');
    if (keys.length === 0) {
      return res.status(400).json({ error: '更新する項目がありません' });
    }

    const setClause = keys.map(k => `\`${k}\` = ?`).join(', ');
    const values = keys.map(k => updates[k] === '' ? null : updates[k]);
    values.push(gno);

    const sql = `UPDATE TBL24XXX SET ${setClause} WHERE gno = ?`;
    await connection.execute(sql, values);
    
    res.json({ message: '更新しました' });
  } catch (error) {
    console.error('Update Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 4. 削除API
app.delete('/api/delete/:gno', async (req, res) => {
  const gno = req.params.gno;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    const sql = 'DELETE FROM TBL24XXX WHERE gno = ?';
    await connection.execute(sql, [gno]);
    
    res.json({ message: '削除しました' });
  } catch (error) {
    console.error('Delete Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 5. ダッシュボード集計API（新規追加）
app.get('/api/dashboard', async (req, res) => {
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);

    // ① t2_Salestableの全レコードのQuantity合計を取得
    const [salesRows] = await connection.execute(
      'SELECT COALESCE(SUM(amount), 0) AS totalSales FROM t2_Salestable where date(created_at)=curdate()'
    );

    // ② t2_Ordertabileの全レコードのQuantity合計を取得
    const [orderRows] = await connection.execute(
      //作成年月日はyyyy/mm/ddで比較する

      'SELECT COALESCE(SUM(Quantity), 0) AS totalOrders FROM t2_Ordertabile where date(created_at)=curdate()'
    );

    res.json({
      totalSales: Number(salesRows[0].totalSales),
      totalOrders: Number(orderRows[0].totalOrders)
    });
  } catch (error) {
    console.error('Dashboard Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 6. 注文確定API（t2_Ordertabile・t2_Salestable へ同時INSERT ＋ t2_Stocktabile 在庫減算）
app.post('/api/orders', async (req, res) => {
  const { items } = req.body;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: '商品が追加されていません' });
  }
  if (items.length > 99) {
    return res.status(400).json({ error: '1回の会計で登録できる明細は99件までです' });
  }

  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    await connection.beginTransaction();

    // 現在の最大OrderIDから会計番号部分（100で割った商）を取得
    const [maxRows] = await connection.execute(
      'SELECT COALESCE(MAX(OrderID), 0) AS maxId FROM t2_Ordertabile'
    );
    const maxOrderId = Number(maxRows[0].maxId);
    const currentReceiptId = Math.floor(maxOrderId / 100);
    const nextReceiptId = currentReceiptId >= 1001 ? currentReceiptId + 1 : 1001;

    if (nextReceiptId > 9999) {
      throw new Error('会計番号が上限（9999）に達しました');
    }

    const orderSql = `
      INSERT INTO t2_Ordertabile (OrderID, ProductName, Quantity, created_at, amount)
      VALUES (?, ?, ?, NOW(), ?)
    `;
    const salesSql = `
      INSERT INTO t2_Salestable (OrderID, ProductName, Quantity, created_at, amount)
      VALUES (?, ?, ?, NOW(), ?)
    `;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const lineNo = i + 1;
      const orderId = nextReceiptId * 100 + lineNo;
      const itemName = item.name;
      const orderQty = Number(item.qty);
      const amount = Number(item.price) * orderQty;

      // ① 在庫テーブル（t2_Stocktabile）の対象商品をロックして現在在庫を確認
      const [stockRows] = await connection.execute(
        'SELECT MerchandiseID, ProductName, Quantity FROM t2_Stocktabile WHERE TRIM(ProductName) = TRIM(?) LIMIT 1 FOR UPDATE',
        [itemName]
      );

      // 在庫マスタに該当商品がある場合、在庫チェックと減算を実行
      if (stockRows.length > 0) {
        const stock = stockRows[0];
        const currentStock = Number(stock.Quantity ?? 0);

        if (currentStock < orderQty) {
          throw new Error(`「${itemName}」の在庫が不足しています（現在在庫: ${currentStock}個 / 注文数: ${orderQty}個）`);
        }

        await connection.execute(
          'UPDATE t2_Stocktabile SET Quantity = Quantity - ?, created_at = NOW() WHERE MerchandiseID = ?',
          [orderQty, stock.MerchandiseID]
        );
      }

      // ② 注文テーブル・売上テーブルへ登録
      const params = [orderId, itemName, orderQty, amount];
      await connection.execute(orderSql, params);
      await connection.execute(salesSql, params);
    }

    await connection.commit();
    res.json({
      message: '注文を登録し、在庫を更新しました。',
      receiptId: nextReceiptId
    });
  } catch (error) {
    if (connection) await connection.rollback();
    console.error('Order Insert Error:', error);
    const statusCode = error.message.includes('在庫が不足') ? 400 : 500;
    res.status(statusCode).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// 7. 会計別一覧取得API（新規追加：t2_Salestable を会計番号単位で集計・明細取得）
app.get('/api/receipts', async (req, res) => {
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);

    // OrderIDの上4桁（FLOOR(OrderID / 100)）を会計番号として全明細を取得（新しい会計順・明細連番順）
    const sql = `
      SELECT
        FLOOR(OrderID / 100) AS receiptId,
        OrderID,
        ProductName,
        Quantity,
        amount,
        DATE_FORMAT(created_at, '%Y/%m/%d %H:%i') AS createdAt
      FROM t2_Salestable
      WHERE OrderID >= 100101
      ORDER BY receiptId DESC, OrderID ASC
    `;
    const [rows] = await connection.execute(sql);

    // 会計番号ごとにグループ化してレスポンスを整形
    const receiptMap = new Map();
    for (const row of rows) {
      const id = row.receiptId;
      if (!receiptMap.has(id)) {
        receiptMap.set(id, {
          receiptId: id,
          createdAt: row.createdAt,
          totalQty: 0,
          totalAmount: 0,
          items: []
        });
      }
      const group = receiptMap.get(id);
      group.totalQty += Number(row.Quantity);
      group.totalAmount += Number(row.amount);
      group.items.push({
        orderId: row.OrderID,
        productName: row.ProductName,
        quantity: Number(row.Quantity),
        amount: Number(row.amount)
      });
    }

    res.json(Array.from(receiptMap.values()));
  } catch (error) {
    console.error('Receipts Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});
// ==========================================
// 8. 在庫管理API（t2_Stocktabile）
// ==========================================
// ① 在庫一覧取得（入荷予定日の自動反映 ＋ 分類2桁・キーワード検索対応）
app.get('/api/stocks', async (req, res) => {
  const keyword = (req.query.q || '').trim();
  const category = (req.query.cat || '').trim(); // 分類2桁（例: "01"）
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);

    // 入荷予定日を過ぎたデータの自動加算＆クリア
    await connection.execute(`
      UPDATE t2_Stocktabile
      SET 
        Quantity = COALESCE(Quantity, 0) + COALESCE(Quantity2, 0),
        Input_at = NULL,
        Quantity2 = NULL,
        created_at = NOW()
      WHERE Input_at IS NOT NULL AND Input_at <= NOW()
    `);

    let sql = `
      SELECT 
        MerchandiseID,
        ProductName,
        Quantity,
        Tamount,
        Quantity2,
        DATE_FORMAT(Input_at, '%Y-%m-%dT%H:%i') AS Input_at_iso,
        DATE_FORMAT(created_at, '%Y/%m/%d %H:%i:%s') AS created_at
      FROM t2_Stocktabile
      WHERE 1=1
    `;
    const params = [];

    // 分類（上2桁）が指定された場合（例: "01" -> "01%"）
    if (category !== '') {
      sql += ` AND LPAD(MerchandiseID, 4, '0') LIKE ?`;
      params.push(`${category}%`);
    }

    // キーワード（商品番号4桁ゼロ埋め または 商品名）が指定された場合
    if (keyword !== '') {
      sql += ` AND (LPAD(MerchandiseID, 4, '0') LIKE ? OR ProductName LIKE ?)`;
      params.push(`%${keyword}%`, `%${keyword}%`);
    }

    sql += ` ORDER BY MerchandiseID ASC`;

    const [rows] = await connection.execute(sql, params);
    res.json(rows);
  } catch (error) {
    console.error('Stock Select Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// ② 在庫新規登録（created_at = NOW() をセット）
app.post('/api/stocks', async (req, res) => {
  const { MerchandiseID, ProductName, Quantity, Quantity2, Input_at } = req.body;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    const sql = `
      INSERT INTO t2_Stocktabile 
        (MerchandiseID, ProductName, Quantity, Quantity2, Input_at, created_at)
      VALUES (?, ?, ?, ?, ?, NOW())
    `;
    const params = [
      Number(MerchandiseID),
      ProductName,
      Quantity !== '' && Quantity !== null ? Number(Quantity) : null,
      Quantity2 !== '' && Quantity2 !== null ? Number(Quantity2) : null,
      Input_at ? Input_at.replace('T', ' ') + ':00' : null
    ];
    await connection.execute(sql, params);
    res.json({ message: '在庫データを新規登録しました' });
  } catch (error) {
    console.error('Stock Insert Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// ③ 在庫更新（created_at = NOW() をセット）
app.put('/api/stocks/:id', async (req, res) => {
  const id = req.params.id;
  const { ProductName, Quantity, Quantity2, Input_at } = req.body;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    const sql = `
      UPDATE t2_Stocktabile
      SET 
        ProductName = ?, 
        Quantity = ?, 
        Quantity2 = ?, 
        Input_at = ?, 
        created_at = NOW()
      WHERE MerchandiseID = ?
    `;
    const params = [
      ProductName,
      Quantity !== '' && Quantity !== null ? Number(Quantity) : null,
      Quantity2 !== '' && Quantity2 !== null ? Number(Quantity2) : null,
      Input_at ? Input_at.replace('T', ' ') + ':00' : null,
      Number(id)
    ];
    await connection.execute(sql, params);
    res.json({ message: '在庫データを更新しました' });
  } catch (error) {
    console.error('Stock Update Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});

// ④ 在庫削除
app.delete('/api/stocks/:id', async (req, res) => {
  const id = req.params.id;
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);
    await connection.execute('DELETE FROM t2_Stocktabile WHERE MerchandiseID = ?', [Number(id)]);
    res.json({ message: '在庫データを削除しました' });
  } catch (error) {
    console.error('Stock Delete Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});
// ==========================================
// 9. 月別売上集計API（t2_Salestable）
// ==========================================
app.get('/api/reports/monthly', async (req, res) => {
  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);

    // 今年の月別売上合計を t2_Salestable から集計
    const sql = `
      SELECT 
        MONTH(created_at) AS month,
        COALESCE(SUM(amount), 0) AS total
      FROM t2_Salestable
      WHERE created_at IS NOT NULL
        AND YEAR(created_at) = YEAR(CURDATE())
      GROUP BY MONTH(created_at)
      ORDER BY month ASC
    `;
    const [rows] = await connection.execute(sql);

    res.json(rows);
  } catch (error) {
    console.error('Monthly Report Error:', error);
    res.status(500).json({ error: error.message });
  } finally {
    if (connection) await connection.end();
  }
});
// ==========================================
// 10. ログイン認証API（DB照合・ログイン日時更新対応）
// ==========================================
app.post('/api/login', async (req, res) => {
  const { userId, password } = req.body;

  // 未入力チェック
  if (!userId || !password) {
    return res.status(400).json({
      success: false,
      message: 'ユーザーIDとパスワードを入力してください'
    });
  }

  let connection;
  try {
    connection = await mysql.createConnection(dbConfig);

    // t2_Logintable から一致するユーザーを検索
    const sql = `
      SELECT Pkeyid, userid
      FROM t2_Logintable
      WHERE userid = ? AND passwordid = ?
      LIMIT 1
    `;
    const [rows] = await connection.execute(sql, [userId, password]);

    if (rows.length > 0) {
      const user = rows[0];

      // ログイン成功時に created_at（ログイン日付）を現在日時で更新
      await connection.execute(
        'UPDATE t2_Logintable SET created_at = NOW() WHERE Pkeyid = ?',
        [user.Pkeyid]
      );

      res.json({
        success: true,
        message: 'ログイン成功',
        userId: user.userid
      });
    } else {
      res.status(401).json({
        success: false,
        message: 'ユーザーIDまたはパスワードが違います'
      });
    }
  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({
      success: false,
      message: 'サーバーエラーが発生しました: ' + error.message
    });
  } finally {
    if (connection) await connection.end();
  }
});

// 変更前
// app.listen(PORT, () => {

// 変更後（0.0.0.0 を指定）
app.listen(PORT, '0.0.0.0', () => {
    console.log(`サーバー起動中: http://localhost:${PORT}`);
});
