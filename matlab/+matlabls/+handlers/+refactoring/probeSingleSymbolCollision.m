function [matlabls__whichRaw__, matlabls__existCode__] = probeSingleSymbolCollision (matlabls__probeCand__)
    % PROBESINGLESYMBOLCOLLISION Runs which('-all') and exist() in an isolated
    % workspace with no local helper functions or ordinary variable names that
    % could shadow candidate symbol names during refactoring collision checks.

    % Copyright 2026 The MathWorks, Inc.

    matlabls__whichRaw__ = which(matlabls__probeCand__, '-all');
    matlabls__existCode__ = double(exist(matlabls__probeCand__));
end
