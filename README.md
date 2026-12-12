# PDF Studio

Lecteur et éditeur PDF de bureau (Electron + pdf.js + pdf-lib).

## Lancer

Il faut [Node.js](https://nodejs.org) 20 ou plus récent.

```bash
npm install
npm start
```

## Créer l'installeur

```bash
npm run dist:win     # .exe (Windows)
npm run dist:mac     # .dmg (macOS, à lancer sur un Mac)
npm run dist:linux   # AppImage
```

L'installeur est créé dans `release/`. Il associe les fichiers `.pdf` à l'application, qui apparaît ensuite dans « Ouvrir avec ».

## Fonctions

| Domaine | Fonctions |
|---|---|
| Lecture | Défilement continu, zoom (Ctrl+molette, largeur, page entière), miniatures, recherche (sans tenir compte des accents), sélection et copie du texte, PDF protégés par mot de passe (en lecture seule) |
| Reconnaissance de texte (OCR) | Rend sélectionnable, copiable et cherchable le texte des scans et captures d'écran (français, anglais et autres langues latines, y compris le code sur fond sombre). Tout se fait hors ligne |
| Annotations | Surlignage, dessin libre, rectangle, texte, notes, gomme. On peut déplacer ce qu'on a placé, le redimensionner et en changer la couleur, l'épaisseur ou la taille. Annuler/rétablir sur tout |
| Pages | Pivoter, supprimer, réordonner par glisser-déposer, insérer une page blanche, fusionner d'autres PDF, extraire la sélection, diviser en une page par fichier |
| Conversion | Word (`.docx`, texte modifiable avec titres, listes et images), PNG, JPEG, page web (`.html`) et texte (`.txt`). Les pages sans texte passent d'abord par l'OCR |
| Compression | Crée une copie plus légère (3 niveaux) en allégeant les images et les tracés vectoriels. Le texte reste net et sélectionnable |
| Formulaires | Champs texte, cases à cocher, boutons radio, listes. Ils restent remplissables après l'enregistrement |
| Signature | Dessinée ou importée en image, gardée en mémoire. On la place d'un clic, puis on peut la redimensionner |

## Raccourcis

`V` sélection · `Espace` (maintenu) ou main : déplacer la vue · `H` surligner · `D` dessin · `R` rectangle · `T` texte · `N` note · `S` signature · `E` gomme · `Suppr` supprimer l'annotation sélectionnée · `Échap` revenir à la sélection · `Ctrl+O / S / Maj+S` ouvrir / enregistrer / enregistrer sous · `Ctrl+Z / Ctrl+Maj+Z` annuler / rétablir · `Ctrl+F` rechercher · `Ctrl+Maj+T` reconnaître le texte · `F4` miniatures · double-clic sur un texte pour le modifier.

## À savoir

- À l'enregistrement, les surlignages, dessins, textes et signatures sont intégrés à la page. Ils restent modifiables tant que l'app est ouverte, mais plus après réouverture du fichier. Les notes, elles, sont enregistrées comme de vrais commentaires PDF : elles restent modifiables ici et visibles dans Acrobat ou Aperçu.
- Le texte ajouté utilise Helvetica : les accents français passent, mais les caractères grecs, les emoji, etc. sont remplacés par `?`.
- L'OCR utilise la puce graphique (WebGPU) à partir de 3 pages, et le processeur pour les petits travaux ou si elle ne convient pas. Le modèle de lecture est PP-OCRv6 small, dont on a retiré les caractères chinois et japonais de la dernière couche : même résultat en écriture latine, mais deux fois moins lourd.
- L'OCR (PaddleOCR PP-OCRv6, modèles dans `models/`) pose un texte invisible sur l'image : l'apparence ne change pas. Il peut se tromper sur certains caractères (`l` et `1`, `O` et `0`) : relisez le code et les chiffres. Pivotez d'abord les pages affichées de travers. Sur une page à plusieurs colonnes, les lignes des colonnes peuvent se mélanger.
- La conversion en Word reconstitue les paragraphes à partir de la position du texte : les tableaux deviennent des colonnes alignées par tabulations, et les couleurs du texte et les dessins vectoriels ne sont pas repris.
- La compression laisse telles quelles les images en CMJN, JPEG 2000 et noir et blanc 1 bit. Un PDF fait uniquement de texte ne gagne presque rien.
- Un PDF chiffré s'ouvre en lecture seule.

## Structure

```
main.js        processus principal : fenêtre, menus, dialogues de fichiers
ocr.js         pilote le moteur de reconnaissance de texte
ocr-worker.js  moteur OCR, dans un processus séparé
preload.js     pont sécurisé entre l'interface et le système
src/index.html interface
src/style.css  thème
src/app.js     rendu, outils, pages, formulaires, export
src/canvas.js  encodage des images
src/convert.js  conversion vers Word, images, HTML et texte
src/compress.js compression des images et des tracés, nettoyage du fichier
```
