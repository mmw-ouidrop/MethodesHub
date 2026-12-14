const PROP = PropertiesService.getScriptProperties();

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function checkPassword(providedPassword) {
  const expected = PROP.getProperty('APP_PASSWORD');
  if (!expected) {
    throw new Error("Propriété APP_PASSWORD manquante dans Apps Script.");
  }
  return String(providedPassword || '') === String(expected);
}

function notionFetch(endpoint, method, payload) {
  const token = PROP.getProperty('NOTION_TOKEN');
  if (!token) {
    throw new Error("Propriété NOTION_TOKEN manquante dans Apps Script.");
  }

  const res = UrlFetchApp.fetch('https://api.notion.com/v1' + endpoint, {
    method: method || 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Notion-Version': '2022-06-28'
    },
    payload: payload ? JSON.stringify(payload) : undefined
  });

  const code = res.getResponseCode();
  const data = JSON.parse(res.getContentText() || '{}');
  if (code < 200 || code >= 300) {
    throw new Error(data.message || ('Notion HTTP ' + code));
  }
  return data;
}

function getText(prop) {
  if (!prop) return '';
  if (prop.title) return prop.title.map(t => t.plain_text).join('');
  if (prop.rich_text) return prop.rich_text.map(t => t.plain_text).join('');
  return '';
}

function parseCommentRichText(richTextArr) {
  const full = (richTextArr || []).map(t => t.plain_text).join('').trim();
  const m = full.match(/^\[([^\]]+)\]\s+([^(]+?)\s*(?:\(([^)]+)\))?\s*:\s*([\s\S]+)$/);
  if (m) {
    return {
      type: m[1].trim(),
      author: m[2].trim(),
      dateLabel: (m[3] || '').trim(),
      message: m[4].trim()
    };
  }
  return {
    type: 'Commentaire',
    author: 'Notion',
    dateLabel: '',
    message: full
  };
}

function getPageComments(pageId) {
  const res = notionFetch('/comments?block_id=' + encodeURIComponent(pageId) + '&page_size=100', 'get');
  return (res.results || []).map(c => {
    const parsed = parseCommentRichText(c.rich_text);
    const createdLabel = c.created_time ? new Date(c.created_time).toLocaleDateString('fr-FR') : '';
    return {
      id: c.id,
      toolId: pageId,
      type: parsed.type,
      author: parsed.author,
      message: parsed.message,
      dateLabel: parsed.dateLabel || createdLabel
    };
  }).reverse();
}

function getCatalogData() {
  const toolsDbId = PROP.getProperty('TOOLS_DB_ID');
  if (!toolsDbId) {
    throw new Error("Propriété TOOLS_DB_ID manquante dans Apps Script.");
  }

  const toolsRes = notionFetch('/databases/' + toolsDbId + '/query', 'post', {
    sorts: [{ property: 'Nom', direction: 'ascending' }]
  });

  const comments = [];
  const tools = (toolsRes.results || [])
    .filter(page => page.properties.Actif ? page.properties.Actif.checkbox !== false : true)
    .map(page => {
      const p = page.properties;
      const iconObj = page.icon;
      let icon = getText(p.Icone);

      // Récupère aussi une image déposée dans un champ "Files" si utilisé
      if (!icon && p.Icone?.files?.length) {
        const f = p.Icone.files[0];
        icon = f.external?.url || f.file?.url || '';
      }
      if (!icon && iconObj) {
        icon = iconObj.type === 'emoji' ? iconObj.emoji : (iconObj.external?.url || iconObj.file?.url || '🛠️');
      }

      try {
        const pageComments = getPageComments(page.id);
        for (const c of pageComments) comments.push(c);
      } catch (e) {}

      return {
        id: page.id,
        name: getText(p.Nom) || 'Sans nom',
        description: getText(p.Description),
        url: p.URL?.url || '#',
        icon: icon || '🛠️',
        color: getText(p.Couleur) || '#2563eb',
        updates: getText(p['Dernieres ameliorations']) || 'Aucune amélioration récente.',
        category: p.Categorie?.select?.name || ''
      };
    });

  return { tools, comments };
}

function doGet() {
  return jsonResponse({ ok: false, error: 'Accès protégé. Utilisez l\'interface MéthodesHub.' });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');

    // Vérification systématique du mot de passe
    if (!checkPassword(body.password)) {
      return jsonResponse({ ok: false, authError: true, error: 'Mot de passe incorrect.' });
    }

    // Action 1 : Chargement des outils et commentaires
    if (body.action === 'getData') {
      const data = getCatalogData();
      return jsonResponse({ ok: true, tools: data.tools, comments: data.comments });
    }

    // Action 2 : Publication d'un commentaire Notion sur la page de l'outil
    if (body.action === 'addComment') {
      if (!body.toolId || !body.author || !body.message) {
        return jsonResponse({ ok: false, error: 'Champs requis manquants.' });
      }

      const type = body.type || 'Commentaire';
      const dateLabel = new Date().toLocaleDateString('fr-FR');
      const line = '[' + type + '] ' + body.author + ' (' + dateLabel + ') : ' + body.message;

      const created = notionFetch('/comments', 'post', {
        parent: { page_id: body.toolId },
        rich_text: [
          {
            type: 'text',
            text: { content: line }
          }
        ]
      });

      return jsonResponse({
        ok: true,
        comment: {
          id: created.id || ('cm-' + Date.now()),
          toolId: body.toolId,
          author: body.author,
          type: type,
          message: body.message,
          dateLabel: dateLabel
        }
      });
    }

    return jsonResponse({ ok: false, error: 'Action non supportée.' });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message });
  }
}