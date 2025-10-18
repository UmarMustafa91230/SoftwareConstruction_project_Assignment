
# Cloth Store - Converted to Node.js (Express) + SQLite

## Features
- Browse products
- Session-based shopping cart (per client)
- Checkout with stock validation
- Simulated asynchronous payment gateway (event-driven)
- Atomic stock decrement using SQLite transactions
- Simple EJS views + HTML/CSS

## Run locally
1. Install dependencies:
   ```
   npm install
   ```
2. Start server:
   ```
   npm start
   ```
3. Open `http://localhost:5000` in your browser.

## Notes on concurrency & atomicity
- SQLite transactions (BEGIN TRANSACTION / COMMIT / ROLLBACK) are used to ensure atomic stock updates to prevent race conditions.
- Payment processing is simulated using `setTimeout` and emits events (`payment_success`, `payment_failed`) when finished (non-blocking).
- Each client has an isolated session storing their cart.

