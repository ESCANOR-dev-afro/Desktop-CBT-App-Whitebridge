import React, { useState } from 'react';
import { Calculator, X, Delete } from 'lucide-react';
import { evaluateScientificExpression } from '../utils/scientificMath';

export default function ScientificCalculatorModal({ isOpen, onClose }) {
  const [expression, setExpression] = useState('');
  const [display, setDisplay] = useState('0');
  const [lastAnswer, setLastAnswer] = useState('0');
  const [angleMode, setAngleMode] = useState('DEG'); // 'DEG' | 'RAD'
  const [secondMode, setSecondMode] = useState(false);
  const [justEvaluated, setJustEvaluated] = useState(false);

  if (!isOpen) return null;

  const isErrorState = display === 'Error' || String(display).startsWith('Err:');

  const appendToken = (token, { startsNewIfEvaluated = false } = {}) => {
    if (isErrorState) {
      setExpression(token);
      setDisplay(token);
      setJustEvaluated(false);
      return;
    }

    if (justEvaluated) {
      if (startsNewIfEvaluated) {
        setExpression(token);
        setDisplay(token);
        setJustEvaluated(false);
        return;
      }
      const nextExpr = `${lastAnswer}${token}`;
      setExpression(nextExpr);
      setDisplay(nextExpr);
      setJustEvaluated(false);
      return;
    }

    const nextExpr = expression ? `${expression}${token}` : token;
    setExpression(nextExpr);
    setDisplay(nextExpr);
  };

  const handleClear = () => {
    setExpression('');
    setDisplay('0');
    setJustEvaluated(false);
  };

  const handleDelete = () => {
    if (isErrorState || justEvaluated) {
      handleClear();
      return;
    }
    if (!expression || expression.length <= 1) {
      setExpression('');
      setDisplay('0');
      return;
    }
    const next = expression.slice(0, -1);
    setExpression(next);
    setDisplay(next);
  };

  const handleToggleSign = () => {
    if (isErrorState) return;
    if (justEvaluated || !expression) {
      const base = justEvaluated ? lastAnswer : display;
      if (!base || base === '0') return;
      const toggled = base.startsWith('-') ? base.slice(1) : `-${base}`;
      setExpression(toggled);
      setDisplay(toggled);
      setJustEvaluated(false);
      return;
    }
    const wrapped = expression.startsWith('-(') && expression.endsWith(')')
      ? expression.slice(2, -1)
      : `-(${expression})`;
    setExpression(wrapped);
    setDisplay(wrapped);
  };

  const handleReciprocal = () => {
    if (isErrorState) return;
    const base = justEvaluated ? lastAnswer : (expression || display);
    if (!base) return;
    const next = `1÷(${base})`;
    setExpression(next);
    setDisplay(next);
    setJustEvaluated(false);
  };

  const handleEquals = () => {
    const targetExpr = expression || display;
    if (!targetExpr || isErrorState) return;
    try {
      const result = evaluateScientificExpression(targetExpr, {
        angleMode,
        ans: Number(lastAnswer) || 0,
      });
      setDisplay(result);
      setLastAnswer(result);
      setExpression(`${targetExpr} =`);
      setJustEvaluated(true);
    } catch (_) {
      setDisplay('Error');
      setJustEvaluated(false);
    }
  };

  const sciBtnClass =
    'py-2 px-1 bg-slate-200/80 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-bold text-[11px] rounded-xl hover:bg-slate-300 dark:hover:bg-slate-700 transition-colors cursor-pointer select-none';
  const numBtnClass =
    'py-2.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-bold text-sm rounded-xl hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors cursor-pointer select-none';
  const opBtnClass =
    'py-2.5 bg-[#F96302] hover:bg-[#E05500] text-white font-bold text-sm rounded-xl transition-colors cursor-pointer select-none';

  return (
    <div className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 z-50 w-[336px] sm:w-[368px] bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden animate-fade-in transition-colors">
      {/* Header Bar */}
      <div className="bg-slate-900 text-white px-4 py-2.5 border-b border-slate-800 flex items-center justify-between select-none">
        <div className="flex items-center gap-2 font-bold text-xs uppercase tracking-wider text-orange-300">
          <Calculator className="w-4 h-4" />
          <span>Scientific Calculator</span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setAngleMode((prev) => (prev === 'DEG' ? 'RAD' : 'DEG'))}
            className="px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 cursor-pointer"
            title="Toggle Degrees / Radians"
          >
            {angleMode}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-300 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Screen Display */}
      <div className="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-right">
        <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
          <span>Ans = {lastAnswer}</span>
          <span className="truncate max-w-[200px]">{justEvaluated ? expression : ''}</span>
        </div>
        <div className="text-xl sm:text-2xl font-bold font-mono text-slate-900 dark:text-white tracking-wide truncate mt-1">
          {display}
        </div>
      </div>

      {/* Scientific Function Keys (5 columns) */}
      <div className="p-2.5 bg-slate-100 dark:bg-slate-900/95 space-y-1.5">
        <div className="grid grid-cols-5 gap-1.5">
          <button
            type="button"
            onClick={() => setSecondMode((prev) => !prev)}
            className={`py-2 px-1 font-extrabold text-[11px] rounded-xl border transition-colors cursor-pointer select-none ${
              secondMode
                ? 'bg-[#F96302] border-[#F96302] text-white'
                : 'bg-slate-200/80 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200'
            }`}
          >
            2nd
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'asin(' : 'sin(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? 'sin⁻¹' : 'sin'}
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'acos(' : 'cos(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? 'cos⁻¹' : 'cos'}
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'atan(' : 'tan(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? 'tan⁻¹' : 'tan'}
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'pow10(' : 'log(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? '10ˣ' : 'log'}
          </button>

          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'exp(' : 'ln(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? 'eˣ' : 'ln'}
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? 'cbrt(' : 'sqrt(', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            {secondMode ? '∛' : '√'}
          </button>
          <button
            type="button"
            onClick={() => appendToken(secondMode ? '^3' : '^2', { startsNewIfEvaluated: false })}
            className={sciBtnClass}
          >
            {secondMode ? 'x³' : 'x²'}
          </button>
          <button
            type="button"
            onClick={() => appendToken('^', { startsNewIfEvaluated: false })}
            className={sciBtnClass}
          >
            xʸ
          </button>
          <button type="button" onClick={handleReciprocal} className={sciBtnClass}>
            1/x
          </button>

          <button type="button" onClick={() => appendToken('(', { startsNewIfEvaluated: true })} className={sciBtnClass}>
            (
          </button>
          <button type="button" onClick={() => appendToken(')', { startsNewIfEvaluated: false })} className={sciBtnClass}>
            )
          </button>
          <button type="button" onClick={() => appendToken('!', { startsNewIfEvaluated: false })} className={sciBtnClass}>
            n!
          </button>
          <button type="button" onClick={() => appendToken('π', { startsNewIfEvaluated: true })} className={sciBtnClass}>
            π
          </button>
          <button type="button" onClick={() => appendToken('e', { startsNewIfEvaluated: true })} className={sciBtnClass}>
            e
          </button>
        </div>

        {/* Standard Keypad Grid (4 columns) */}
        <div className="grid grid-cols-4 gap-1.5 pt-1">
          <button
            type="button"
            onClick={handleClear}
            className="py-2.5 bg-red-100 dark:bg-red-950/40 border border-red-200 dark:border-red-900/50 text-red-700 dark:text-red-400 font-bold text-xs rounded-xl hover:bg-red-200 dark:hover:bg-red-900/60 transition-colors cursor-pointer"
          >
            AC
          </button>
          <button
            type="button"
            onClick={handleDelete}
            className="py-2.5 bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-bold text-xs rounded-xl hover:bg-slate-300 dark:hover:bg-slate-700 transition-colors flex items-center justify-center cursor-pointer"
            title="Backspace"
          >
            <Delete className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => appendToken('%', { startsNewIfEvaluated: false })}
            className={sciBtnClass}
            title="Modulo"
          >
            %
          </button>
          <button type="button" onClick={() => appendToken('÷', { startsNewIfEvaluated: false })} className={opBtnClass}>
            ÷
          </button>

          <button type="button" onClick={() => appendToken('7', { startsNewIfEvaluated: true })} className={numBtnClass}>7</button>
          <button type="button" onClick={() => appendToken('8', { startsNewIfEvaluated: true })} className={numBtnClass}>8</button>
          <button type="button" onClick={() => appendToken('9', { startsNewIfEvaluated: true })} className={numBtnClass}>9</button>
          <button type="button" onClick={() => appendToken('×', { startsNewIfEvaluated: false })} className={opBtnClass}>×</button>

          <button type="button" onClick={() => appendToken('4', { startsNewIfEvaluated: true })} className={numBtnClass}>4</button>
          <button type="button" onClick={() => appendToken('5', { startsNewIfEvaluated: true })} className={numBtnClass}>5</button>
          <button type="button" onClick={() => appendToken('6', { startsNewIfEvaluated: true })} className={numBtnClass}>6</button>
          <button type="button" onClick={() => appendToken('-', { startsNewIfEvaluated: false })} className={opBtnClass}>-</button>

          <button type="button" onClick={() => appendToken('1', { startsNewIfEvaluated: true })} className={numBtnClass}>1</button>
          <button type="button" onClick={() => appendToken('2', { startsNewIfEvaluated: true })} className={numBtnClass}>2</button>
          <button type="button" onClick={() => appendToken('3', { startsNewIfEvaluated: true })} className={numBtnClass}>3</button>
          <button type="button" onClick={() => appendToken('+', { startsNewIfEvaluated: false })} className={opBtnClass}>+</button>

          <button type="button" onClick={handleToggleSign} className={numBtnClass} title="Toggle Sign">±</button>
          <button type="button" onClick={() => appendToken('0', { startsNewIfEvaluated: true })} className={numBtnClass}>0</button>
          <button type="button" onClick={() => appendToken('.', { startsNewIfEvaluated: true })} className={numBtnClass}>.</button>
          <button
            type="button"
            onClick={handleEquals}
            className="py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm rounded-xl transition-colors cursor-pointer"
          >
            =
          </button>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => appendToken('Ans', { startsNewIfEvaluated: true })}
            className={sciBtnClass}
          >
            Ans
          </button>
          <button
            type="button"
            onClick={() => appendToken('×10^(', { startsNewIfEvaluated: false })}
            className={sciBtnClass}
            title="Multiply by power of 10"
          >
            ×10^
          </button>
        </div>
      </div>
    </div>
  );
}
