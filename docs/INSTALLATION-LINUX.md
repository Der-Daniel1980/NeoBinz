# NeoBinz unter Linux installieren

Diese Anleitung führt Schritt für Schritt durch die Installation, **ohne Vorkenntnisse**.
Sie gilt für alle gängigen Linux-Systeme. Wo sich die Systeme unterscheiden, steht es dabei:

| System | Beispiele | Abschnitt |
|---|---|---|
| **Unveränderliches System** (Image-basiert) | Bazzite, Fedora Silverblue/Kinoite, Aurora, Bluefin, SteamOS | Weg A (Archiv) |
| **Debian-Familie** | Debian, Ubuntu, Linux Mint, Pop!_OS, Zorin | Weg B (.deb-Paket) oder Weg A |
| **Alle anderen** | Fedora Workstation, Arch, Manjaro, openSUSE | Weg A (Archiv) |

NeoBinz ist eine einzige Programmdatei. Es braucht **keine** Administratorrechte und kein Node.js.
Die Oberfläche öffnet sich in einem eigenen Fenster, wenn Chrome, Chromium, Edge oder Brave
installiert ist, auch als Flatpak. Sonst öffnet sie sich als Tab im Standardbrowser.

---

## 1. Herunterladen

Auf der [Release-Seite von NeoBinz](https://github.com/Der-Daniel1980/NeoBinz/releases) den Eintrag öffnen,
der als *Latest* markiert ist. Unter **Assets** herunterladen:

- `neobinz-X.Y.Z-linux-x64.tar.gz`, das **Archiv**. Es passt für jedes System.
- `neobinz_X.Y.Z_amd64.deb`, das **Paket** nur für Debian, Ubuntu und Mint.

> `X.Y.Z` steht für die Versionsnummer, zum Beispiel `0.7.0`.

---

## 2. Installieren

### Weg A: Archiv (empfohlen für Bazzite und alle anderen)

Ein Terminal öffnen. Bei Bazzite heißt es **Ptyxis** oder **Konsole**, im Startmenü unter „Terminal“ suchen.
Dann diese vier Zeilen eingeben und jede mit Enter bestätigen:

```sh
cd ~/Downloads
tar xzf neobinz-0.7.0-linux-x64.tar.gz
cd neobinz-0.7.0-linux-x64
./install.sh
```

![Installation im Terminal](bilder/linux/02-installieren.png)

Das Skript legt NeoBinz in den eigenen Benutzerordner (`~/.local/opt/neobinz`), trägt es ins
**Anwendungsmenü** ein und verknüpft `.nzb`-Dateien mit NeoBinz. Ein Doppelklick auf eine NZB öffnet sie dann in NeoBinz.
Fehlt etwas, zeigt das Skript am Ende **gelbe Hinweise** mit dem passenden Befehl für dein System.
Diese Hinweise erklären die Schritte 3 und 4.

### Weg B: .deb-Paket (Debian, Ubuntu, Mint)

Die `.deb`-Datei doppelklicken und im Software-Center auf **Installieren** klicken. Oder im Terminal:

```sh
sudo apt install ~/Downloads/neobinz_0.7.0_amd64.deb
```

apt installiert par2 und 7-Zip als empfohlene Pakete gleich mit. **Schritt 3 entfällt dann meist.**

---

## 3. Werkzeuge für Reparatur und Entpacken

NeoBinz nutzt zwei kleine Zusatzprogramme: **par2** repariert beschädigte Downloads,
**7-Zip** entpackt die Archive, auch RAR. Ohne sie lädt NeoBinz zwar, repariert und entpackt aber nicht.

**Bazzite, Silverblue und andere unveränderliche Systeme:** Die Werkzeuge dauerhaft ins System aufnehmen
und danach einmal neu starten:

![par2 und 7-Zip mit rpm-ostree](bilder/linux/03-par2-7zip.png)

```sh
rpm-ostree install par2cmdline 7zip
systemctl reboot
```

**Ohne Neustart** geht es über Homebrew, das bei Bazzite schon dabei ist:

![par2 und 7-Zip mit Homebrew](bilder/linux/03b-homebrew.png)

```sh
brew install par2 sevenzip
```

NeoBinz findet die Homebrew-Werkzeuge ab Version 0.7.0 von selbst, auch beim Start aus dem Menü.

**Andere Systeme:**

| System | Befehl |
|---|---|
| Fedora Workstation | `sudo dnf install par2cmdline 7zip` |
| Debian, Ubuntu, Mint | `sudo apt install par2 7zip` |
| Arch, Manjaro | `sudo pacman -S par2cmdline 7zip` |
| openSUSE | `sudo zypper install par2cmdline 7zip` |

---

## 4. Browser für das eigene Fenster (optional)

NeoBinz sieht am besten in einem **eigenen Fenster** aus, ohne Adressleiste und Tabs.
Dafür braucht es Chrome, Chromium, Edge oder Brave. Auf Bazzite ist meist nur Firefox installiert.
Ein Chromium-Browser als Flatpak genügt, entweder über die Software-Anwendung (**Bazaar** bzw. **Discover**,
nach „Chromium“ suchen) oder im Terminal:

![Chromium als Flatpak installieren](bilder/linux/04-browser.png)

```sh
flatpak install flathub org.chromium.Chromium
```

NeoBinz erkennt ab Version 0.7.0 diese Flatpaks von selbst:

| Browser | Flatpak-ID |
|---|---|
| Google Chrome | `com.google.Chrome` |
| Chromium | `org.chromium.Chromium` |
| Microsoft Edge | `com.microsoft.Edge` |
| Brave | `com.brave.Browser` |
| Ungoogled Chromium | `io.github.ungoogled_software.ungoogled_chromium` |

Dein normaler Browser bleibt unverändert. NeoBinz nutzt ein eigenes, getrenntes Profil
(bei Flatpaks unter `~/.var/app/<Flatpak-ID>/data/neobinz-fenster`).

---

## 5. Erster Start

Im Anwendungsmenü **NeoBinz** anklicken. Alternativ im Terminal `neobinz` eingeben.
Beim ersten Start begrüßt dich NeoBinz mit drei Schritten:

![Erster Start](bilder/linux/05-erster-start.jpg)

### Usenet-Server eintragen

**Zu den Einstellungen** → **Usenet-Server** → **+ Server hinzufügen**. Die Zugangsdaten stehen in der
Willkommens-Mail deines Usenet-Anbieters. Port **563** mit **SSL/TLS** ist fast immer richtig.
Mit **Verbindung testen** prüfen und unten rechts **Speichern** klicken.

![Usenet-Server eintragen](bilder/linux/06-server.jpg)

### Ordner prüfen

Unter **Ordner** steht, wohin NeoBinz lädt: unfertige Downloads in einen Arbeitsordner, fertige in den Zielordner.
Die Vorgaben liegen unter `~/Downloads/NeoBinz` und passen meistens.

![Ordner](bilder/linux/07-ordner.png)

### Werkzeuge prüfen

Unter **Werkzeuge** sollten par2 und 7-Zip einen **grünen Punkt** haben. Steht dort „Nicht gefunden“,
Schritt 3 wiederholen und dann **Neu suchen** klicken. UnRAR ist optional, denn 7-Zip entpackt RAR ebenfalls.

![Werkzeuge gefunden](bilder/linux/08-werkzeuge.png)

Fertig! Eine NZB-Datei ins Fenster ziehen oder doppelklicken: NeoBinz lädt, repariert und entpackt sie.

---

## Statistik

Im Reiter **Statistik** steht, wie viel NeoBinz geladen hat, insgesamt und je Monat, dazu die Zahl der fertigen
und fehlgeschlagenen Downloads. Beim ersten Start von Version 0.7.0 füllt NeoBinz die Statistik aus dem
bisherigen Verlauf. Danach zählt es die tatsächlich geladene Datenmenge mit.
Oben unter **Zeitraum** wählst du einen Monat, ein Jahr oder den gesamten Zeitraum. Mit **‹ ›** blätterst du weiter,
und ein Klick auf einen Balken oder eine Zeile der Tabelle wählt diesen Monat bzw. dieses Jahr.

![Statistik (Beispielwerte)](bilder/linux/11-statistik.png)

Die Statistik liegt in `~/.config/neobinz/stats.json`. Updates lassen sie unangetastet,
und **Sichern & Übertragen** nimmt sie auf einen anderen Rechner mit.

---

## Einstellungen von einem anderen Rechner übernehmen

Läuft NeoBinz schon auf einem anderen Rechner, zum Beispiel unter Windows, lassen sich alle Einstellungen
in einem Rutsch mitnehmen: Server, Indexer, Ordner, Nachbearbeitung und die Download-Statistik.

1. Auf dem alten Rechner: **Einstellungen → Sichern & Übertragen → Einstellungen exportieren…**
   Ein Passwort vergeben, dann ist die Datei verschlüsselt. Mit Passwort darf sie auch in einer Cloud liegen.
2. Die Datei auf den Linux-Rechner bringen, per USB-Stick, Nextcloud oder E-Mail.
3. Auf dem Linux-Rechner: **Einstellungen importieren…**, Datei wählen und das Passwort eingeben.
   NeoBinz zeigt vorher an, was übernommen wird. Windows-Ordner wie `E:\Downloads` überspringt
   es automatisch, die Linux-Ordner bleiben erhalten.

![Sichern & Übertragen](bilder/linux/10-sichern.png)

---

## Aktualisieren und Deinstallieren

![Update und Deinstallation](bilder/linux/09-update.png)

- **Update von selbst:** Ab Version 0.10.0 aktualisiert sich die Installation aus dem Archiv selbst: NeoBinz lädt neue Versionen
  im Hintergrund und spielt sie beim Beenden oder beim nächsten Start ein. Abschalten unter *Einstellungen → Updates*.
  Beim .deb-Paket weist NeoBinz nur auf die neue Version hin.
- **Update von Hand:** neues Archiv herunterladen, entpacken und `./install.sh` ausführen, genau wie beim ersten Mal.
  Ein laufendes NeoBinz beendet das Skript selbst. Die Einstellungen bleiben erhalten.
  Mit dem .deb-Paket einfach das neue Paket installieren.
- **Deinstallieren:** `./uninstall.sh` aus dem entpackten Ordner ausführen, bzw. `sudo apt remove neobinz`.
  Die Einstellungen in `~/.config/neobinz` bleiben dabei erhalten. Wer sie nicht mehr braucht, löscht den Ordner selbst.

---

## Wenn etwas nicht klappt

| Problem | Lösung |
|---|---|
| `neobinz: command not found` | Einmal ab- und wieder anmelden. `~/.local/bin` kommt erst dann in den Suchpfad. Bis dahin `~/.local/bin/neobinz` eingeben. |
| NeoBinz öffnet sich als Tab statt im Fenster | Schritt 4: einen Chromium-Browser installieren, NeoBinz beenden und neu starten. |
| par2/7-Zip „Nicht gefunden“ | Nach `rpm-ostree install` neu starten. Bei Homebrew: **Neu suchen** klicken. Notfalls den Pfad unter **Eigener Pfad** eintragen, z. B. `/home/linuxbrew/.linuxbrew/bin/7zz`. |
| `./install.sh: Permission denied` | Das Archiv mit `tar` entpacken (Schritt 2), nicht mit einem grafischen Entpacker. Oder `sh install.sh` verwenden. |
| Oberfläche erreichbar? | NeoBinz läuft unter <http://127.0.0.1:6790>. Diese Adresse funktioniert in jedem Browser. |
| Protokoll ansehen | Im Programm unter **Protokoll** oder in der Datei `~/.config/neobinz/neobinz.log`. |
