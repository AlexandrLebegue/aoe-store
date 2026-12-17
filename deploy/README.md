# Déploiement systemd

L'unité `aoe-store.service` lance le serveur sous l'utilisateur `dev`, sur le port
`8099`, avec les données dans `/home/dev/projects/aoe-store/data`.

## Installation

```bash
# Arrêter une éventuelle instance lancée à la main sur le port 8099
pkill -f 'aoe-store/server/src/index.js' || true

sudo cp /home/dev/projects/aoe-store/deploy/aoe-store.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now aoe-store
systemctl status aoe-store
```

## Journal et redémarrage

```bash
journalctl -u aoe-store -f
sudo systemctl restart aoe-store
```

## Vérification

```bash
curl http://127.0.0.1:8099/api/health
```

Le jeton de publication se trouve dans `data/publish.token` (créé au premier
démarrage, permissions `600`) et n'est jamais exposé par l'API.

## Correction automatique des bugs

Le serveur peut créer une session dans Agent of Empires et lui envoyer le
rapport (texte + image) pour qu'un agent corrige l'application et publie la
mise à jour dans la boutique. Variables à adapter dans l'unité :

- `AOE_API_URL` : URL de l'API AoE (`http://127.0.0.1:8080` sur la même machine,
  `http://192.168.1.60:8080` si la boutique tourne sur `192.168.1.63`) ;
- `AOE_API_TOKEN_FILE` ou `AOE_API_TOKEN` si l'API AoE exige un jeton ;
- `AOE_STORE_PUBLIC_URL` : URL publique de la boutique utilisée dans le prompt
  de l'agent ;
- `AOE_FIX_ENABLED=false` pour désactiver le déclenchement automatique.

Le détail des options et le mapping des projets (`data/projects.json`) sont
documentés dans le README principal, section « Rapports de bug et correction
automatique ».
