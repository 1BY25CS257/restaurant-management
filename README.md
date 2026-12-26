# Saffron & Silk

Restaurant dashboard and table booking prototype. Customer reservations are saved in MongoDB in `customers` (guest contact details and booking count), `bookings` (date, time, table, party size, occasion, special request, and customer reference), and `staff_accounts` (staff credentials and role). The availability endpoint returns table/time details only; it does not return customer phone numbers.

## Connect MongoDB

1. Create a MongoDB database, for example with MongoDB Atlas, and allow your computer's IP address in the project's network access settings.
2. Copy `.env.example` to `.env`. Replace the MongoDB URI, staff email, and staff password placeholders. The first configured staff account is created with the role in `STAFF_ROLE` (`Staff`, `Manager`, or `Chairman`). Keep `.env` private; it is ignored by Git.
3. In Terminal, run:

   ```sh
   npm install
   npm start
   ```

4. Open <http://localhost:3000>.

MongoDB creates the `customers`, `bookings`, and `staff_accounts` collections automatically. Customer records are matched by phone number, so repeat bookings update the same customer record. Staff passwords are stored as scrypt hashes; manager, owner, and chairman revenue is returned only to a valid staff session with one of those roles. Staff sessions expire after eight hours and are cleared when the server restarts. The server binds to localhost for this prototype.

The official MongoDB Node.js driver is used to connect and store records. See the [MongoDB Node.js driver guide](https://www.mongodb.com/docs/drivers/node/current/) for connection setup.
