-- 自带的浏览器、主人的 Chrome、电脑操控不再归哪个岗：以前认领的去掉，不然这个岗会被当成只带这几样。
UPDATE bots SET mcp = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(bots.mcp) WHERE value NOT IN ('browser','chrome','computer') ORDER BY key));
