# demo-dates: the Sureship demo project

A small order list with one real bug: the "Placed" column shows the time in UTC, although
the shop's time zone is in `data/orders.json`. An order placed at 00:30 in Addis Ababa shows
as 21:30 the day before.

The [three-minute demo](https://agenticmind-sh.github.io/sureship/demo.html) starts from this
folder, in a fresh repo, and ends with the fix merged:

```
npx sureship init --from-code
/sureship:fix "the date shows in UTC"
```

## Run it

Node 20 or newer, nothing to install.

```
npm test      # two tests, both pass; none checks the time zone yet
npm start     # the order list on http://localhost:3000
```

## Make a fresh repo from it

```
cp -r examples/demo-dates ~/demo-dates
cd ~/demo-dates
git init -b main
git add -A
git commit -m "Order list"
gh repo create demo-dates --private --source . --push
```

`gh repo create` makes a repo on your GitHub account, so run it yourself when you are ready.

## The bug

`formatPlacedAt` in `src/format.js` is given the shop's time zone and ignores it: it reads the
UTC hours and minutes of the date. A fix reads the date in the given time zone, for example
with `Intl.DateTimeFormat`, and comes with a test for an order placed near midnight.
