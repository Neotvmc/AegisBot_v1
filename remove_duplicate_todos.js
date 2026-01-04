const fs = require('fs');

// Read the file
let content = fs.readFileSync('index.js', 'utf8');

// Split into lines
let lines = content.split('\n');

// Find all TODO command blocks
let todoBlocks = [];
let inTodoBlock = false;
let currentBlock = null;

for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    
    // Check if this is the start of a TODO block
    if (line.includes('// /todo commands') || line.includes('// TODO System Commands')) {
        if (currentBlock) {
            todoBlocks.push(currentBlock);
        }
        currentBlock = { start: i, end: null };
        inTodoBlock = true;
    }
    
    // Check if we're at the end of a TODO block (next command or end of file)
    if (inTodoBlock && (line.includes('if (command ===') && !line.includes("'todo'")) && currentBlock) {
        currentBlock.end = i - 1;
        todoBlocks.push(currentBlock);
        currentBlock = null;
        inTodoBlock = false;
    }
}

// Handle last block if file ends with TODO block
if (currentBlock) {
    currentBlock.end = lines.length - 1;
    todoBlocks.push(currentBlock);
}

console.log('Found TODO blocks:', todoBlocks);

// Keep only the first TODO block, remove the others
if (todoBlocks.length > 1) {
    // Remove blocks from end to start to maintain line numbers
    for (let i = todoBlocks.length - 1; i > 0; i--) {
        const block = todoBlocks[i];
        console.log(`Removing TODO block from line ${block.start} to ${block.end}`);
        lines.splice(block.start, block.end - block.start + 1);
    }
    
    // Write back to file
    fs.writeFileSync('index.js', lines.join('\n'));
    console.log('Removed duplicate TODO blocks successfully!');
} else {
    console.log('No duplicate TODO blocks found.');
}