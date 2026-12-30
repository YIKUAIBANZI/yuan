-- 被纠正过的技能改成去改它，不再问要不要归档（B16、B18）。还开着的这种提议收掉，技能留着。
UPDATE learned SET settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), settled_as='reject'
  WHERE kind='skill_archive' AND settled_at IS NULL AND line LIKE '%试用时被你纠正过，要不要归档';
