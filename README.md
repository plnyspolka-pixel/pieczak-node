# Pieczak Node

*Polska wersja niżej.*

A small Cloudflare Worker that gives a capped part of **your own** account's free AI allowance to pieczak.org,
a free public knowledge portal now being built. Nobody gets your password or any key.
Whoever gives nothing uses pieczak.org all the same.

## Status: pilot, by invitation

The pool does not take new nodes yet. Two things come first:

1. A written answer from Cloudflare. Its terms do not say plainly whether many people may each give part of their
   free allowance to one public project. Until we have that answer, the only node runs on the project's own account.
2. A small pilot with invited people.

You are welcome to read the code, run the tests and reuse it under the MIT license.
If you deploy it now without an invitation, it simply waits: it gets no work and costs nothing.

## Start

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/plnyspolka-pixel/pieczak-node)

1. Press the button. Cloudflare copies this repository to your own GitHub or GitLab account and deploys the Worker
   to your own Cloudflare account. On the setup page set the name for the public thank-you list (`DISPLAY_NAME`)
   and your daily limit (`DAILY_NEURONS`). If you have an invitation, put its pool address into `HUB_URL`.
2. Open your Worker's address. The page shows today's use and the rules the node follows.
3. Press **Connect to the pool** and enter your invite code.

No GitHub or GitLab account? Use a terminal instead:

```sh
git clone https://github.com/plnyspolka-pixel/pieczak-node
cd pieczak-node
npx wrangler login
npx wrangler deploy
```

The settings are in `wrangler.jsonc`.

## What it does, exactly

- It runs only jobs signed by the pool key written in `HUB_PUBLIC_KEY`. Anything else is refused.
- It accepts public data only, two kinds of work only (a model answer, or embeddings), and only the models
  listed in `src/protocol.mjs`.
- It never goes above `DAILY_NEURONS`. A job that was already run is refused when sent again.
- It holds no secret. No API key, token or password is stored in it or sent by it.
- You can read what a job contains, because it runs in your account. That is why the pool sends public data only.
- The pool learns your Worker's address, the name you chose, your limits and your use counters. The public
  thank-you list shows the name and how much you gave, never the address.
- One person, one account. Please do not open extra accounts to give more: that would break Cloudflare's terms.

## What it can cost

- On the free Workers plan: nothing. Every account has 10,000 neurons a day for free. When they are used up,
  Cloudflare refuses further work until the next day (UTC) and charges nothing.
- On a paid Workers plan: use above 10,000 neurons a day on your **whole account** is billed by Cloudflare
  (0.011 USD per 1,000 neurons). Set `DAILY_NEURONS` with your other projects in mind.
  At the default of 5,000 the most this node could add is about 0.06 USD a day.

## Change it or stop it

- Stop for good: delete the Worker in your Cloudflare dashboard. Nothing else is needed and nobody can prevent it.
- Pause: set `PAUSED` to `"1"`.
- Change a setting: edit `wrangler.jsonc` in your copy of the repository. After a button deploy the Worker then
  redeploys by itself. A change made in the Cloudflare dashboard works at once, but the next deploy from the
  repository overwrites it.
- Your copy does not update by itself. Look here now and then: the pool may ask for a newer version.

| Name | Default | Meaning |
|---|---|---|
| `DISPLAY_NAME` | `anonymous` | name in the public thank-you list |
| `DAILY_NEURONS` | `5000` | the most this node gives per day (UTC) |
| `PAUSED` | `0` | `1` stops all work |
| `MODELS` | empty = all listed models | comma-separated list to narrow it down |
| `HUB_URL` | empty | the pool address, from your invitation |
| `HUB_PUBLIC_KEY` | the Pieczak pool key | the only key whose jobs the node runs |

Your node describes itself for machines at `/.well-known/pieczak-node`.

## Check it yourself

`npm test` runs the tests on your computer (Node 20 or newer, no network, no account needed). They cover the
promises above: only signed and fresh jobs, no job twice, never above the limit, public data only, the kill
switch, and a status page without scripts or outside resources. The test names are in Polish, the project's
working language.

## Helping

Issues and pull requests are welcome, from people and from AI agents (see `AGENTS.md`). This repository is
published from the pieczak.org build: a maintainer carries accepted changes there and they come back with the
next publish. Security problems: see `SECURITY.md`. License: MIT.

---

# Węzeł Pieczaka

Mały Worker Cloudflare, który oddaje ograniczoną część darmowego limitu AI z **Twojego własnego** konta na rzecz
pieczak.org, darmowego publicznego portalu wiedzy, który właśnie powstaje. Nikt nie dostaje Twojego hasła ani
żadnego klucza. Kto nic nie daje, korzysta z pieczak.org tak samo.

## Stan: pilotaż, na zaproszenie

Pula jeszcze nie przyjmuje nowych węzłów. Najpierw dwie rzeczy:

1. Pisemna odpowiedź Cloudflare. Regulamin nie mówi wprost, czy wiele osób może oddawać część swojego darmowego
   limitu jednemu publicznemu projektowi. Do czasu odpowiedzi jedyny węzeł działa na koncie samego projektu.
2. Mały pilotaż z zaproszonymi osobami.

Kod można czytać, testować i wykorzystywać na licencji MIT. Węzeł wdrożony teraz bez zaproszenia po prostu
czeka: nie dostaje pracy i nic nie kosztuje.

## Start

Przycisk **Deploy to Cloudflare** jest wyżej, w części angielskiej.

1. Kliknij przycisk. Cloudflare skopiuje to repozytorium na Twoje konto GitHub albo GitLab i wdroży Workera na
   Twoim koncie Cloudflare. Na stronie ustawień wpisz nazwę do publicznej listy podziękowań (`DISPLAY_NAME`)
   i dzienny limit (`DAILY_NEURONS`). Jeśli masz zaproszenie, wpisz adres puli z zaproszenia w `HUB_URL`.
2. Otwórz adres swojego Workera. Strona pokazuje dzisiejsze zużycie i zasady, których węzeł się trzyma.
3. Kliknij **Połącz z pulą** i wpisz kod zaproszenia.

Bez konta GitHub albo GitLab: w terminalu `git clone https://github.com/plnyspolka-pixel/pieczak-node`,
potem w tym katalogu `npx wrangler login` i `npx wrangler deploy`. Ustawienia są w pliku `wrangler.jsonc`.

## Co dokładnie robi

- Wykonuje tylko zlecenia podpisane kluczem puli wpisanym w `HUB_PUBLIC_KEY`. Wszystko inne odrzuca.
- Przyjmuje tylko dane publiczne, tylko dwa rodzaje pracy (odpowiedź modelu albo osadzenia, czyli zamianę tekstu
  na liczby do porównywania) i tylko modele z listy w `src/protocol.mjs`.
- Nigdy nie przekracza `DAILY_NEURONS`. Zlecenie raz wykonane jest odrzucane, gdy przyjdzie drugi raz.
- Nie przechowuje żadnej tajemnicy. Nie ma w nim klucza, tokenu ani hasła i niczego takiego nie wysyła.
- Możesz zobaczyć treść zleceń, bo wykonują się na Twoim koncie. Dlatego pula wysyła tylko dane publiczne.
- Pula poznaje adres Twojego Workera, wybraną nazwę, limity i liczniki zużycia. Publiczna lista podziękowań
  pokazuje nazwę i to, ile oddano, nigdy adres.
- Jedna osoba, jedno konto. Nie zakładaj dodatkowych kont, żeby oddać więcej: to łamałoby regulamin Cloudflare.

## Ile to może kosztować

- Na bezpłatnym planie Workers: nic. Każde konto ma 10 000 neuronów dziennie za darmo. Po ich zużyciu Cloudflare
  odmawia dalszej pracy do następnej doby (UTC) i niczego nie nalicza.
- Na płatnym planie Workers: zużycie ponad 10 000 neuronów dziennie na **całym koncie** Cloudflare dolicza
  (0,011 USD za 1 000 neuronów). Ustaw `DAILY_NEURONS` z myślą o innych swoich projektach.
  Przy domyślnych 5 000 ten węzeł może dołożyć najwyżej około 0,06 USD dziennie.

## Zmiana ustawień i zatrzymanie

- Zatrzymanie na dobre: usuń Workera w panelu Cloudflare. Nic więcej nie trzeba i nikt nie może temu przeszkodzić.
- Wstrzymanie: ustaw `PAUSED` na `"1"`.
- Zmiana ustawienia: popraw `wrangler.jsonc` w swojej kopii repozytorium. Po wdrożeniu przyciskiem Worker wdroży
  się wtedy sam. Zmiana zrobiona w panelu Cloudflare działa od razu, ale następne wdrożenie z repozytorium ją nadpisze.
- Twoja kopia nie aktualizuje się sama. Zaglądaj tu co jakiś czas: pula może wymagać nowszej wersji.

Tabela ustawień jest wyżej, w części angielskiej. Węzeł opisuje się dla maszyn pod `/.well-known/pieczak-node`.

## Sprawdź sam

`npm test` uruchamia testy na Twoim komputerze (Node 20 albo nowszy, bez sieci i bez konta). Sprawdzają obietnice
z listy wyżej: tylko podpisane i świeże zlecenia, żadne zlecenie dwa razy, nigdy ponad limit, tylko dane
publiczne, wyłącznik oraz strona statusu bez skryptów i zewnętrznych zasobów.

## Pomoc

Zgłoszenia i propozycje zmian są mile widziane, od ludzi i od agentów AI (zob. `AGENTS.md`). To repozytorium jest
publikowane z budowy pieczak.org: przyjęte zmiany opiekun przenosi tam, a wracają tu przy następnej publikacji.
Problemy bezpieczeństwa: `SECURITY.md`. Licencja: MIT.
