
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const bodyParser = require('body-parser');
const path = require('path');
const events = require('events');

const app = express();
const PORT = process.env.PORT || 5000;

// Event emitter for payments (event-driven)
const paymentEmitter = new events.EventEmitter();

app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Session store (so each client has own cart)
app.use(session({
  store: new SQLiteStore({ db: 'sessions.sqlite', dir: './db' }),
  secret: 'change_this_secret',
  resave: false,
  saveUninitialized: true,
  cookie: { maxAge: 24*60*60*1000 }
}));

// Initialize SQLite DB
const DBSOURCE = path.join(__dirname, 'db', 'store.db');
const db = new sqlite3.Database(DBSOURCE, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (err) => {
  if (err) {
    console.error('Failed to open DB', err);
    process.exit(1);
  }
});

// Create tables and seed sample products if empty
db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    price REAL,
    stock INTEGER,
    description TEXT
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    items TEXT, -- json string
    total REAL,
    status TEXT -- pending, paid, failed
  )`);
  // seed sample products
  db.get("SELECT count(*) as c FROM products", (err, row) => {
    if (row && row.c === 0) {
      const stmt = db.prepare("INSERT INTO products (name, price, stock, description) VALUES (?, ?, ?, ?)");
      stmt.run("Blue Shirt", 25.0, 10, "Comfortable cotton blue shirt");
      stmt.run("Black Jeans", 45.0, 5, "Slim fit black jeans");
      stmt.run("Leather Jacket", 120.0, 2, "Stylish leather jacket");
      stmt.finalize();
      console.log("Seeded sample products.");
    }
  });
});

// Helper: get cart from session
function getCart(req) {
  if (!req.session.cart) req.session.cart = [];
  return req.session.cart;
}

// Routes
app.get('/', (req, res) => {
  db.all("SELECT * FROM products", (err, rows) => {
    if (err) return res.status(500).send("DB error");
    res.render('index', { products: rows, cart: getCart(req) });
  });
});

app.post('/add-to-cart', (req, res) => {
  const { productId, qty } = req.body;
  const q = parseInt(qty) || 1;
  db.get("SELECT * FROM products WHERE id = ?", [productId], (err, prod) => {
    if (err || !prod) return res.status(400).send("Product not found");
    const cart = getCart(req);
    const existing = cart.find(i => i.id === prod.id);
    if (existing) existing.qty += q;
    else cart.push({ id: prod.id, name: prod.name, price: prod.price, qty: q });
    req.session.cart = cart;
    return res.redirect('/');
  });
});

app.get('/cart', (req, res) => {
  const cart = getCart(req);
  res.render('cart', { cart });
});

// Checkout: create an order with status 'pending', then simulate async payment
app.post('/checkout', (req, res) => {
  const cart = getCart(req);
  if (!cart || cart.length === 0) return res.send("Cart is empty.");

  // Calculate total
  const total = cart.reduce((s,i) => s + i.price*i.qty, 0);

  // Create order row with status pending
  const itemsJson = JSON.stringify(cart);
  db.run("INSERT INTO orders (items, total, status) VALUES (?, ?, ?)", [itemsJson, total, 'pending'], function(err) {
    if (err) return res.status(500).send("DB error creating order.");
    const orderId = this.lastID;

    // Simulate async payment: non-blocking, event-driven
    simulatePayment(orderId, total);

    // clear user's cart immediately (client sees order placed)
    req.session.cart = [];
    res.render('order_pending', { orderId, total });
  });
});

// Payment simulation: asynchronous non-blocking operation
function simulatePayment(orderId, amount) {
  // Simulate network delay and success/failure
  setTimeout(() => {
    // Random success/failure (80% success)
    const success = Math.random() < 0.8;
    if (success) {
      // Before marking paid, we must decrement stock atomically
      db.serialize(() => {
        db.run("BEGIN TRANSACTION");
        // Parse order items
        db.get("SELECT items FROM orders WHERE id = ?", [orderId], (err, row) => {
          if (err || !row) {
            db.run("ROLLBACK");
            paymentEmitter.emit('payment_failed', orderId, "Order not found");
            return;
          }
          const items = JSON.parse(row.items);
          // Check stock availability
          let outOfStock = null;
          const checks = items.map(it => {
            return new Promise((resolve, reject) => {
              db.get("SELECT stock FROM products WHERE id = ?", [it.id], (err, r) => {
                if (err) return reject(err);
                if (!r || r.stock < it.qty) outOfStock = it;
                resolve();
              });
            });
          });
          Promise.all(checks).then(() => {
            if (outOfStock) {
              db.run("ROLLBACK");
              paymentEmitter.emit('payment_failed', orderId, "Insufficient stock for " + outOfStock.name);
              return;
            }
            // decrement stocks
            const updates = items.map(it => {
              return new Promise((resolve, reject) => {
                db.run("UPDATE products SET stock = stock - ? WHERE id = ?", [it.qty, it.id], function(err){
                  if (err) return reject(err);
                  resolve();
                });
              });
            });
            Promise.all(updates).then(() => {
              db.run("COMMIT");
              db.run("UPDATE orders SET status = ? WHERE id = ?", ['paid', orderId]);
              paymentEmitter.emit('payment_success', orderId);
            }).catch(e => {
              db.run("ROLLBACK");
              paymentEmitter.emit('payment_failed', orderId, "DB update error");
            });
          }).catch(e => {
            db.run("ROLLBACK");
            paymentEmitter.emit('payment_failed', orderId, "DB check error");
          });
        });
      });
    } else {
      // Payment failed
      db.run("UPDATE orders SET status = ? WHERE id = ?", ['failed', orderId]);
      paymentEmitter.emit('payment_failed', orderId, "Payment gateway declined");
    }
  }, 1500 + Math.floor(Math.random()*2000)); // 1.5-3.5s delay
}

// Event handlers for payments
paymentEmitter.on('payment_success', (orderId) => {
  console.log("Payment success for order", orderId);
  // Placeholder: send email/notification logic could go here
});

paymentEmitter.on('payment_failed', (orderId, reason) => {
  console.log("Payment failed for order", orderId, "Reason:", reason);
  // On failure, restore stock if reserved (in this design we only decrement on success)
});

// View order status
app.get('/order/:id', (req, res) => {
  const id = req.params.id;
  db.get("SELECT * FROM orders WHERE id = ?", [id], (err, row) => {
    if (err || !row) return res.status(404).send("Order not found");
    res.render('order_status', { order: row });
  });
});

app.get('/products', (req, res) => {
  db.all("SELECT * FROM products", (err, rows) => {
    if (err) return res.status(500).send("DB error");
    res.json(rows);
  });
});

app.listen(PORT, () => {
  console.log("Server started on port", PORT);
  console.log("Open http://localhost:" + PORT);
});
