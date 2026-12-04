UPDATE jobs SET type = 'web_search', requires = array_replace(array_replace(requires, 'search:tavily', 'search:web'), 'job:search_tavily', 'job:web_search') WHERE type = 'search_tavily';
