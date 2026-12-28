function testGroupedWorkspaceParsing()
    % Compare each batch result to MATLAB's individual document parser.
    % Copyright 2026 The MathWorks, Inc.
    folder = tempname;
    mkdir(folder);
    cleanup = onCleanup(@() rmdir(folder, 's'));
    names = "task" + (1:67);
    paths = fullfile(folder, names + ".m");
    sources = strings(size(names));
    bodies = {
        'y = x .* x;'
        'if x > 0\n  y = abs(x);\nelseif x == 0\n  y = 0;\nelse\n  y = -x;\nend'
        'switch x\n  case 1\n    y = x;\n  otherwise\n    y = task1(x);\nend'
        'for i = 1:3\n  x = x + i;\nend\ny = x;'
        'try\n  y = x.field;\ncatch err\n  y = err.message;\nend'
        'f = @(v) v+x;\ny = f(1);'
        'global counter\ncounter = counter + 1;\ny = counter;'
        'p = @task3;\ny = feval(p, x);'
        'persistent cache\nif isempty(cache)\n  cache = x;\nend\ny = cache;'
        'y = x.a(1).b + sum(x.v);'
        's = "text";\ny = s + x;'
    };
    for k = 1:numel(names)
        body = sprintf(bodies{1 + mod(k - 1, numel(bodies))});
        sources(k) = sprintf('function y = %s(x)\n%s\nend\n', names(k), body);
    end
    compare(paths, sources, 0, 67);
    % Mix eligible functions with independent sections, local functions and scripts.
    mixed = sources(1:8);
    mixed(2) = "%% Calculate" + newline + mixed(2);
    mixed(3) = "v = task1(5);" + newline;
    mixed(4) = mixed(4) + "function z = local()" + newline + "z = 1;" + newline + "end" + newline;
    mixed(6) = replace(mixed(6), "f = ", "%% Input" + newline + "f = ");
    mixed(7) = strip(mixed(7));
    compare(paths(1:8), mixed, 0, 3);
    compare(paths(1:4), sources(1:4), 1024, 0);
    compare(paths(1), sources(1), 0, 0);
    % Identically named public functions in different folders cannot share a scope.
    duplicates = fullfile(folder, ["left", "right"], "task1.m");
    compare(duplicates, sources([1 1]), 0, 0);
    compare(fullfile(folder, "+pkg", names(1:3) + ".m"), sources(1:3), 0, 0);
    disp('Grouped and individual workspace parses agree')
end

function compare(paths, sources, limit, expectedGrouped)
    [items, ~, grouped] = matlabls.handlers.indexing.parseInfoFromFiles(paths, limit, sources);
    assert(grouped == expectedGrouped, 'Expected %d grouped files, got %d', expectedGrouped, grouped)
    for k = 1:numel(paths)
        reference = matlabls.handlers.indexing.parseInfoFromDocument(char(sources(k)), char(paths(k)), limit);
        assert(strcmp(items{k}.filePath, paths(k)) && strcmp(items{k}.status, 'ok'))
        a = rmfield(reference, 'timeToIndex');
        b = rmfield(items{k}.codeData, 'timeToIndex');
        assert(isequaln(a, b), 'Different code data for %s', paths(k))
    end
end
