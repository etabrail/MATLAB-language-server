function testMatlabStartup()
    % Run in a fresh MATLAB process. This test resets the session path.
    % Copyright 2026 The MathWorks, Inc.
    startFolder = pwd;
    server = fullfile(startFolder, 'matlab');
    tmp = tempname;
    mkdir(tmp);
    cleanup = onCleanup(@() rmdir(tmp, 's'));
    connection = fullfile(tmp, 'connection.json');
    initmatlabls(connection, false);
    info = jsondecode(fileread(connection));
    assert(strcmp(info.release, ['R' version('-release')]))
    assert(strcmp(info.version, version))
    assert(info.pid == feature('getpid') && info.port > 0)
    checkShadows(server, startFolder)

    % The shadow must call MATLAB's original function and reinstall the server.
    addpath(tmp)
    restoredefaultpath()
    assert(~any(strcmp(strsplit(path, pathsep), tmp)))
    assert(strcmp(which('initmatlabls'), fullfile(server, 'initmatlabls.m')))
    checkShadows(server, startFolder)
    disp('MATLAB startup and path reset passed')
end

function checkShadows(server, startFolder)
    assert(strcmp(pwd, startFolder))
    names = {'input', 'edit', 'restoredefaultpath'};
    if isMATLABReleaseOlderThan('R2023a')
        names = {'input', 'clc', 'edit', 'restoredefaultpath'};
    end
    folders = strsplit(path, pathsep);
    for k = 1:numel(names)
        name = names{k};
        root = fullfile(server, 'shadows', name);
        assert(strcmp(folders{k}, root), 'Unexpected path order for %s', name)
        assert(strcmp(which(name), fullfile(root, [name '.m'])))
    end
end
