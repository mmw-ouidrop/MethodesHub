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

function getCatalogData() {
  const token = PROP.getProperty('NOTION_TOKEN');
  const toolsDbId = PROP.getProperty('TOOLS_DB_ID');
  if (!token || !toolsDbId) {
    throw new Error("Propriétés NOTION_TOKEN ou TOOLS_DB_ID manquantes.");
  }

  const toolsRes = notionFetch('/databases/' + toolsDbId + '/query', 'post', {
    sorts: [{ property: 'Nom', direction: 'ascending' }]
  });

  const activePages = (toolsRes.results || []).filter(page =>
    page.properties.Actif ? page.properties.Actif.checkbox !== false : true
  );

  const tools = activePages.map(page => {
    const p = page.properties;
    const iconObj = page.icon;
    let icon = getText(p.Icone);

    if (!icon && p.Icone?.files?.length) {
      const f = p.Icone.files[0];
      icon = f.external?.url || f.file?.url || '';
    }
    if (!icon && iconObj) {
      icon = iconObj.type === 'emoji' ? iconObj.emoji : (iconObj.external?.url || iconObj.file?.url || '🛠️');
    }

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

  // Récupération parallèle des commentaires de toutes les pages actives
  const comments = [];
  if (tools.length > 0) {
    const commentRequests = tools.map(t => ({
      url: 'https://api.notion.com/v1/comments?block_id=' + encodeURIComponent(t.id) + '&page_size=100',
      method: 'get',
      muteHttpExceptions: true,
      headers: {
        'Authorization': 'Bearer ' + token,
        'Notion-Version': '2022-06-28'
      }
    }));

    const responses = UrlFetchApp.fetchAll(commentRequests);
    responses.forEach((res, idx) => {
      if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
        const cData = JSON.parse(res.getContentText() || '{}');
        const pageId = tools[idx].id;
        const pageComments = (cData.results || []).map(c => {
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

        for (const item of pageComments) comments.push(item);
      }
    });
  }

  return { tools, comments };
}

function doGet() {
  return jsonResponse({ ok: false, error: 'Accès protégé. Utilisez l\'interface MéthodesHub.' });
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');

    if (!checkPassword(body.password)) {
      return jsonResponse({ ok: false, authError: true, error: 'Mot de passe incorrect.' });
    }

    if (body.action === 'getData') {
      const data = getCatalogData();
      return jsonResponse({ ok: true, tools: data.tools, comments: data.comments });
    }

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