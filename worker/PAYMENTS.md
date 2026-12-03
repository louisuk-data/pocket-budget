# £2 unlock: setup

The extra themes and photo background are unlocked with a one-off £2 payment through **Stripe**. The money goes to your bank account. Nobody's card details touch Pocket Budget: Stripe runs the payment page.

The pieces:
- **A Stripe Payment Link**, which is the page where people pay £2.
- **A small Cloudflare Worker** (`worker/unlock.js`), which asks Stripe whether a payment went through. It can only *read* payments, never move money.
- **Two lines in `app.js`**, which point the app at the first two.

## 1. Stripe account

1. Sign up at stripe.com and fill in your details and the bank account to be paid into. Stripe checks your identity before it pays anything out.
2. Stripe charges a fee on each payment. Check their current UK pricing. On £2 the fee is a noticeable share.

## 2. Create the product and payment link

1. In the Stripe Dashboard, go to **Product catalogue → Add product**.
   - Name: Pocket Budget themes and photo background
   - Price: £2.00, **one-off**
2. Open the product and choose **Create payment link**.
3. Under **After payment**, choose **Don't show confirmation page → Redirect customers to your website**. Use this URL exactly:
   `https://louisuk-data.github.io/pocket-budget/?paid={CHECKOUT_SESSION_ID}`
4. Save it. Note the link (`https://buy.stripe.com/...`) and its ID, which starts `plink_` and is shown on the link's page.

Tip: try everything in Stripe's **test mode** first. You can pay with Stripe's test card `4242 4242 4242 4242`.

## 3. A restricted key for the checker

1. Go to **Developers → API keys → Create restricted key**.
2. Give it **Checkout Sessions: Read** and nothing else.
3. Copy the key (starts `rk_`).

## 4. The unlock Worker (Cloudflare)

1. Go to **Workers & Pages → Create → Create Worker**. Name it `pocket-unlock`, then **Deploy**.
2. Click **Edit code**, paste in all of `worker/unlock.js`, then **Deploy**.
3. Open **Settings → Variables and Secrets** and add:
   - `STRIPE_KEY` (Secret): the restricted key from step 3
   - `PAYMENT_LINK` (Text): the `plink_...` ID
   - `APP_ORIGIN` (Text): `https://louisuk-data.github.io`
4. Note the Worker address, for example `https://pocket-unlock.yourname.workers.dev`.

## 5. Point the app at them

Near the top of the looks section in `app.js`, fill in:

```js
const PAY = {link: 'https://buy.stripe.com/...', api: 'https://pocket-unlock.yourname.workers.dev'};
```

Or send both addresses to Claude to do it.

## How buyers unlock

- **Website:** tap **Unlock for £2** and pay. They come straight back to the app, already unlocked.
- **Android app:** payment opens in the browser. When they switch back to the app, it checks automatically. There is also an **I have paid: check now** button.
- **Another phone:** Settings shows each buyer's unlock code. Entering it under **Restore** unlocks that phone too.

## Good to know

- **Bypassing:** the app is open source and the unlock is stored on the phone, so a determined person could get around it. That's normal for a £2 cosmetic extra.
- **Consumer rules:** UK rules for digital content usually mean telling buyers what they get before they pay, and that the unlock is delivered straight away. Stripe's payment page lets you add this text.
